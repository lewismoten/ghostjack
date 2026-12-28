// Regression tests for the agent bridge. All captures, config, and fake camera state
// live in a separate temporary tree per test. Run: node --test tools/agent-media-test.mjs
import assert from 'node:assert/strict';
import childProcess, { spawn, execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { once } from 'node:events';
import fs, {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  renameSync,
  symlinkSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { chromium } from 'playwright-core';
import test from 'node:test';

const root = new URL('../', import.meta.url);
const ffmpeg = process.env.FFMPEG || 'ffmpeg';
const read = (name) => readFileSync(new URL(name, root), 'utf8');

async function until(check, timeout = 4000) {
  const end = performance.now() + timeout;
  while (performance.now() < end) {
    if (await check()) return;
    await sleep(20);
  }
  assert.fail('timed out waiting for fixture');
}

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'gj-agent-'));
  const servers = [];
  t.after(async () => {
    await Promise.all(servers.map((stop) => stop('SIGTERM')));
    rmSync(dir, { recursive: true, force: true });
  });
  const path = (name) => join(dir, name);
  const write = (name, value) => writeFileSync(path(name), value);
  mkdirSync(path('web'));
  copyFileSync(new URL('web/saved-shots.js', root), path('web/saved-shots.js'));
  cpSync(new URL('src/', root), path('src'), { recursive: true });
  copyFileSync(
    new URL('fixtures/agent-camera.mjs', import.meta.url),
    path('camera.mjs'),
  );
  mkdirSync(path('captures'));
  mkdirSync(path('.config/ghostjack'), { recursive: true });
  write('.config/ghostjack/token', 'offline-test');
  write(
    'home.cjs',
    "require('node:os').homedir = () => __dirname; require('node:module').syncBuiltinESMExports();",
  );
  const fakeFfmpeg = path('ffmpeg');
  // A nonempty output exists before sleep, just as during a microphone capture.
  writeFileSync(
    fakeFfmpeg,
    `#!/bin/sh
cd "$(dirname "$0")" || exit 1
previous=''
for output do
  if test "$previous" = -t; then seconds=$output; fi
  if test "$output" = 'scale=64:36,format=gray' && test -f fail-thumb; then
    case "$(cat fail-thumb):$(cat thumb-results)" in
      always:*|first:|second:M) printf F >> thumb-results; exit 1 ;;
    esac
    # Every successful preview below emits the same 2304 zero bytes.
    printf M >> thumb-results
  fi
  # The final picture's conversion (not a thumbnail) can hang until killed.
  if test "$output" = mjpeg && test -f stall-reshape; then
    echo $$ > reshape-pid
    exec sleep 30
  fi
  previous=$output
done
case "$output" in
  pipe:1)
    if test -f exit-code; then printf 'partial'; exit "$(cat exit-code)"; fi
    if test -f stall; then echo $$ > thumb-pid; exec sleep 2; fi
    cat >/dev/null
    head -c 2304 /dev/zero ;;
  *)
    echo "$seconds" > "$output"
    head -c 2048 /dev/zero >> "$output"
    # An encoder that fails after writing part of its file.
    if test -f encoder-exit; then exit "$(cat encoder-exit)"; fi
    if test -f stubborn; then
      trap '' INT
      echo $$ > encoder-pid
      exec sleep 60
    fi
    if test -f recording; then exec sleep 5; fi ;;
esac
`,
    { mode: 0o755 },
  );
  // The synthetic encoder records its requested duration on the first line.
  writeFileSync(
    path('ffprobe'),
    '#!/bin/sh\nfor file do :; done\nhead -n 1 "$file"\n',
    { mode: 0o755 },
  );
  const env = {
    TMPDIR: dir,
    GJ_LOCK_PARENT: dir,
    GJ_FAKE_CAMERA: path('camera.mjs'),
    FFMPEG: fakeFfmpeg,
    GJ_CAPTURE_DIR: path('captures'),
  };
  async function bridge(
    bin = fakeFfmpeg,
    overrides = {},
    duringStartup,
    timeoutMs = 10000,
  ) {
    const probe = createServer().listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const port = probe.address().port;
    await new Promise((resolve) => probe.close(resolve));
    const args = ['--require', path('home.cjs'), path('src/server.mjs')];
    const options = {
      cwd: dir,
      env: {
        ...process.env,
        ...env,
        PORT: String(port),
        HOST: '127.0.0.1',
        FFMPEG: bin,
        ...overrides,
      },
    };
    const child = spawn(process.execPath, args, {
      ...options,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const startDuplicate = (overrides = {}) =>
      childProcess.spawnSync(process.execPath, args, {
        ...options,
        env: { ...options.env, ...overrides },
        timeout: 5000,
        killSignal: 'SIGKILL',
        encoding: 'utf8',
      });
    let stderr = '';
    child.stderr.on('data', (data) => (stderr += data));
    const closed = once(child, 'close');
    const stop = async (signal = 'SIGTERM') => {
      child.kill(signal);
      return closed;
    };
    servers.push(stop);
    const ready = once(child.stdout, 'data');
    const url = `http://${options.env.HOST}:${port}`;
    let timer;
    try {
      await Promise.race([
        Promise.all([ready, duringStartup?.({ url, child })]),
        closed.then(() => {
          throw new Error(`bridge exited before readiness: ${stderr}`);
        }),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`bridge readiness timed out: ${stderr}`)),
            timeoutMs,
          );
        }),
      ]);
    } catch (error) {
      child.kill('SIGKILL');
      await closed;
      throw error;
    } finally {
      clearTimeout(timer);
    }
    const api = (route, body, signal, headers = {}) =>
      fetch(`http://127.0.0.1:${port}/api/${route}`, {
        method: body != null ? 'POST' : 'GET',
        signal,
        body: typeof body === 'string' ? body : body && JSON.stringify(body),
        headers: { Authorization: 'Bearer offline-test', ...headers },
      });
    return { api, stop, startDuplicate, url };
  }
  async function load(module, bin = fakeFfmpeg) {
    const previous = new Map(
      Object.keys(env).map((key) => [key, process.env[key]]),
    );
    Object.assign(process.env, env, { FFMPEG: bin });
    try {
      return await import(pathToFileURL(path('src/' + module)));
    } finally {
      for (const [key, value] of previous)
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
  }
  return { path, write, bridge, load, env };
}

test('Q1572 a short slot write leaves all nine saved shots readable', async (t) => {
  const f = fixture(t);
  const config = '.config/ghostjack';
  const file = config + '/shots.json';
  const slots = Array.from({ length: 9 }, (_, i) => ({
    name: 'S' + i,
    pan: 0,
    tilt: 0,
    crop: null,
  }));
  const seed = JSON.stringify(slots);
  f.write(file, seed);
  // Simulate a filesystem accepting only the first 388 bytes. Intercept the
  // replacement by its contents so this also exercises a direct live write.
  f.write(
    'short-write.cjs',
    `const fs = require('node:fs');
const write = fs.writeFileSync;
fs.writeFileSync = (file, data, options) => {
  if (typeof data === 'string' && data.includes('"Longer name"')) {
    write(file, data.slice(0, ${seed.length}), options);
    throw new Error('injected short write');
  }
  return write(file, data, options);
};
require('node:module').syncBuiltinESMExports();`,
  );
  const { api } = await f.bridge(undefined, {
    NODE_OPTIONS: `--require "${f.path('short-write.cjs')}"`,
  });
  assert.deepEqual(await (await api('shots')).json(), slots);
  const entries = readdirSync(f.path(config)).sort();
  const failed = await api('shots/1', { ...slots[0], name: 'Longer name' });
  assert.equal(failed.status, 502);
  assert.equal((await failed.json()).error, 'injected short write');
  assert.equal(readFileSync(f.path(file), 'utf8'), seed);
  assert.deepEqual(readdirSync(f.path(config)).sort(), entries);
  const saved = await api('shots');
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), slots);
});

test('Q934 shutdown removes an interrupted nonempty microphone capture', async (t) => {
  const f = fixture(t);
  f.write('recording', '');
  const { api, stop } = await f.bridge();
  const pending = api('listen', { seconds: 20 }).catch(() => null);
  const captures = () =>
    existsSync(f.path('captures/agent-media'))
      ? readdirSync(f.path('captures/agent-media'))
      : [];
  await until(() =>
    captures().some(
      (name) => statSync(f.path('captures/agent-media/' + name)).size > 0,
    ),
  );
  assert.deepEqual(await stop(), [0, null]);
  await pending;
  assert.deepEqual(captures(), []);
});

test('Q934 restart sweeps only bridge-generated capture names', async (t) => {
  const f = fixture(t);
  const first = await f.bridge();
  for (const name of [
    'agent-abcdef123456.wav',
    'agent-abcdef123456.m4a',
    'agent-abcdef123456.mp4',
    'rec-abcdef123456.mp4',
    'agent-keep.wav',
    'agent-abcdef123456.jpg',
    'owner.wav',
  ])
    f.write('captures/' + name, 'synthetic');
  await first.stop('SIGKILL');
  await f.bridge();
  assert.deepEqual(readdirSync(f.path('captures')).sort(), [
    '.ghostjack-lock',
    '.ghostjack-validated',
    'agent-abcdef123456.jpg',
    'agent-keep.wav',
    'owner.wav',
  ]);
});

async function finishRecording(api) {
  const start = await api('record/scoped/start', {});
  assert.equal(start.status, 202);
  const { id } = await start.json();
  const stop = await api(`record/${id}/stop`, {});
  assert.equal((await stop.json()).status, 'ready');
  return id;
}

test('GJR-01 a port collision preserves the running bridge recording and active listen', async (t) => {
  const f = fixture(t);
  const { api, stop, startDuplicate } = await f.bridge();
  const id = await finishRecording(api);
  const recording = f.path(`captures/rec-${id}.mp4`);
  const original = readFileSync(recording);

  f.write('stubborn', '');
  const listen = api('listen', { seconds: 20 }).catch(() => null);
  await until(() => existsSync(f.path('encoder-pid')));
  const dir = f.path('captures/agent-media');
  const [name] = readdirSync(dir);
  const audioFile = join(dir, name);
  const audio = readFileSync(audioFile);
  assert.ok(audio.length > 0);

  const duplicate = startDuplicate();
  assert.equal(duplicate.status, 1);
  assert.match(duplicate.stderr, /EADDRINUSE/);
  assert.deepEqual(readFileSync(recording), original);
  assert.deepEqual(readFileSync(audioFile), audio);
  const download = await api(`record/${id}`);
  assert.equal(download.status, 200);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), original);
  await stop();
  await listen;
});

test('GJR-08 a second port cannot sweep a live bridge capture root', async (t) => {
  const f = fixture(t);
  const { api, startDuplicate } = await f.bridge();
  const id = await finishRecording(api);
  const before = await api(`record/${id}`);
  assert.equal(before.status, 200);
  const original = Buffer.from(await before.arrayBuffer());
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const duplicate = startDuplicate({ PORT: String(port) });
  assert.equal(duplicate.status, 1);
  assert.match(duplicate.stderr, /capture root is already owned/);
  const after = await api(`record/${id}`);
  assert.equal(after.status, 200);
  assert.deepEqual(Buffer.from(await after.arrayBuffer()), original);
});

async function duplicateOnFreePort(bridge, overrides = {}) {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  return bridge.startDuplicate({ PORT: String(port), ...overrides });
}

async function recordingBytes(api, id) {
  const response = await api(`record/${id}`);
  assert.equal(response.status, 200);
  return Buffer.from(await response.arrayBuffer());
}

test('GJR-08 canonical capture paths survive configured symlink retargeting', async (t) => {
  const f = fixture(t);
  mkdirSync(f.path('other-captures'));
  symlinkSync(f.path('captures'), f.path('capture-alias'));
  const first = await f.bridge(undefined, {
    GJ_CAPTURE_DIR: f.path('capture-alias'),
  });
  const id = await finishRecording(first.api);
  const original = await recordingBytes(first.api, id);
  rmSync(f.path('capture-alias'));
  symlinkSync(f.path('other-captures'), f.path('capture-alias'));
  // Existing downloads and new recordings both remain on the startup target.
  assert.deepEqual(await recordingBytes(first.api, id), original);
  const next = await finishRecording(first.api);
  assert.ok(existsSync(f.path(`captures/rec-${next}.mp4`)));
  const duplicate = await duplicateOnFreePort(first, {
    GJ_CAPTURE_DIR: f.path('captures'),
  });
  assert.equal(duplicate.status, 1);
  assert.match(duplicate.stderr, /capture root is already owned/);
  // The new target is independent now that A never follows the alias again.
  await f.bridge(undefined, { GJ_CAPTURE_DIR: f.path('other-captures') });
  assert.deepEqual(await recordingBytes(first.api, id), original);
  assert.deepEqual(await recordingBytes(first.api, next), original);
});

for (const childFirst of [true, false]) {
  for (const child of ['agent-media', 'agent-media/nested']) {
    test(`GJR-08 overlapping roots preserve downloads: ${child}, ${childFirst ? 'child' : 'parent'} first`, async (t) => {
      const f = fixture(t);
      const parent = f.path('captures');
      const nested = join(parent, child);
      const first = await f.bridge(undefined, {
        GJ_CAPTURE_DIR: childFirst ? nested : parent,
      });
      const id = await finishRecording(first.api);
      const original = await recordingBytes(first.api, id);
      const duplicate = await duplicateOnFreePort(first, {
        TMPDIR: mkdtempSync(f.path('other-tmp-')),
        GJ_CAPTURE_DIR: childFirst ? parent : nested,
      });
      assert.equal(duplicate.status, 1);
      assert.match(duplicate.stderr, /capture root.*owned/);
      assert.deepEqual(await recordingBytes(first.api, id), original);
    });
  }
}

test('GJR-08 a refused duplicate preserves movement journals and restart grace', async (t) => {
  const f = fixture(t);
  const first = await f.bridge();
  const move = await first.api('move', {
    dx: 10,
    trackAim: true,
    attempt: 'ownership-grace',
  });
  assert.equal(move.status, 200);
  const { ticket } = await move.json();
  const config = f.path('.config/ghostjack');
  const snapshot = () =>
    Object.fromEntries(
      readdirSync(config).map((name) => [
        name,
        readFileSync(join(config, name)).toString('base64'),
      ]),
    );
  const before = snapshot();
  const duplicate = await duplicateOnFreePort(first);
  assert.equal(duplicate.status, 1);
  assert.match(duplicate.stderr, /capture root is already owned/);
  const after = snapshot();
  await first.stop('SIGKILL');
  const restarted = await f.bridge();
  await sleep(250);
  const restored = await (await restarted.api('aim')).json();
  assert.ok(
    restored.openMoves.includes(ticket),
    'restart grace survives a refused duplicate',
  );
  assert.deepEqual(
    after,
    before,
    'refused startup leaves every config byte intact',
  );
});

test('GJR-08 a pre-lock legacy bridge keeps its verified recording download', async (t) => {
  const f = fixture(t);
  const files = [
    'server.mjs',
    'record.mjs',
    'capture-paths.mjs',
    'media.mjs',
    'say.mjs',
  ];
  for (const file of files) {
    f.write(
      `src/${file}`,
      execFileSync('git', ['show', `8388996:src/${file}`], {
        cwd: new URL('../', import.meta.url),
        encoding: 'utf8',
      }),
    );
  }
  const legacy = await f.bridge();
  assert.equal(existsSync(f.path('captures.ghostjack-lock')), false);
  const id = await finishRecording(legacy.api);
  const original = await recordingBytes(legacy.api, id);
  for (const file of files) f.write(`src/${file}`, read(`src/${file}`));
  const updated = await duplicateOnFreePort(legacy);
  const download = await recordingBytes(legacy.api, id);
  assert.deepEqual(download, original);
  assert.equal(updated.status, 1);
  assert.match(updated.stderr, /legacy|unmarked/);
});

// IPC gates keep the winner alive until the parent has checked the refusal.
function rootContender(t, f, dir = f.path('captures')) {
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { ownCaptureRoot } from './src/capture-paths.mjs';
    process.send('entered');
    process.once('message', async () => {
      try {
        const release = await ownCaptureRoot();
        process.send('owned');
        process.once('message', () => { release(); process.exit(0); });
      } catch (error) {
        console.error(error.message);
        process.exit(1);
      }
    });
  `,
    ],
    {
      cwd: f.path('.'),
      env: { ...process.env, ...f.env, GJ_CAPTURE_DIR: dir },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    },
  );
  const messages = [];
  let stderr = '';
  child.on('message', (message) => messages.push(message));
  child.stderr.on('data', (data) => (stderr += data));
  const closed = once(child, 'close');
  t.after(async () => {
    child.kill('SIGKILL');
    await closed;
  });
  return { child, messages, closed, error: () => stderr };
}

test('72fffaa F4 all simultaneous siblings can own children of a retired root', async (t) => {
  const f = fixture(t);
  const parent = rootContender(t, f);
  await until(() => parent.messages.includes('entered'));
  parent.child.send('acquire');
  await until(() => parent.messages.includes('owned'));
  parent.child.send('release');
  assert.deepEqual(await parent.closed, [0, null]);

  for (let round = 0; round < 4; round++) {
    const siblings = Array.from({ length: 6 }, (_, i) =>
      rootContender(t, f, f.path('captures/child-' + i)),
    );
    await until(() => siblings.every((c) => c.messages.includes('entered')));
    for (const c of siblings) c.child.send('acquire');
    await until(() =>
      siblings.every(
        (c) => c.messages.includes('owned') || c.child.exitCode !== null,
      ),
    );
    for (const c of siblings)
      assert.ok(c.messages.includes('owned'), c.error());
    for (const c of siblings) c.child.send('release');
    for (const c of siblings) assert.deepEqual(await c.closed, [0, null]);
  }
});

test(
  'ae5c0ce F5 simultaneous parent and child capture roots elect exactly one owner',
  { timeout: 10000 },
  async (t) => {
    const f = fixture(t);
    for (let round = 0; round < 12; round++) {
      const parent = mkdtempSync(f.path('captures/round-'));
      const contenders = [parent, join(parent, 'child')].map((dir) =>
        rootContender(t, f, dir),
      );
      try {
        await Promise.all(
          contenders.map(async (c) => {
            const message = await Promise.race([
              once(c.child, 'message').then(([message]) => message),
              c.closed.then(() => assert.fail(c.error())),
            ]);
            assert.equal(message, 'entered');
          }),
        );
        // Both processes have imported their roots before either may acquire.
        // Alternate dispatch order without imposing an election winner.
        const outcomes = Promise.all(
          contenders.map((c) =>
            Promise.race([
              once(c.child, 'message').then(([message]) => message),
              c.closed.then(() => 'refused'),
            ]),
          ),
        );
        for (const c of round % 2 ? [...contenders].reverse() : contenders)
          c.child.send('acquire');
        const results = await outcomes;
        assert.deepEqual(
          [...results].sort(),
          ['owned', 'refused'],
          `round ${round + 1}: exactly one overlapping root must own`,
        );
        const loser = contenders[results.indexOf('refused')];
        assert.deepEqual(await loser.closed, [1, null], loser.error());
        assert.equal(
          loser.error().trim(),
          'overlapping capture root is already owned by a running bridge',
        );
        const winner = contenders[results.indexOf('owned')];
        winner.child.send('release');
        assert.deepEqual(await winner.closed, [0, null], winner.error());
      } finally {
        for (const c of contenders) c.child.kill('SIGKILL');
        await Promise.all(contenders.map((c) => c.closed));
        rmSync(parent, { recursive: true, force: true });
      }
    }
  },
);

test('72fffaa F5 symlink parent traversal selects the native root for existing and missing tails', (t) => {
  const f = fixture(t);
  mkdirSync(f.path('shape/sub'), { recursive: true });
  mkdirSync(f.path('shape/captures'));
  symlinkSync(f.path('shape/sub'), f.path('alias'));
  symlinkSync('alias/../captures', f.path('shortcut'));
  for (const [configured, tail] of [
    ['alias/../captures', 'captures'],
    ['alias/../new/captures', 'new/captures'],
    ['shortcut', 'captures'],
  ]) {
    // Pass the spelling unchanged, relative to the spawned process's cwd.
    const result = childProcess.spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        "import {CAPTURE_DIR} from './src/capture-paths.mjs'; console.log(CAPTURE_DIR);",
      ],
      {
        cwd: f.path('.'),
        env: { ...process.env, ...f.env, GJ_CAPTURE_DIR: configured },
        encoding: 'utf8',
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      result.stdout.trim(),
      join(realpathSync(f.path('shape')), tail),
    );
    assert.ok(statSync(f.path('shape/' + tail)).isDirectory());
  }
  assert.equal(existsSync(f.path('new')), false);
});

test(
  '72fffaa F6 a child can observe a read-only retired volume lock',
  {
    skip: process.getuid() === 0 && 'root bypasses file permissions',
  },
  async (t) => {
    const f = fixture(t);
    const parent = await f.bridge();
    // Rename the live parent so only its volume marker can identify the owner.
    renameSync(f.path('captures'), f.path('retired'));
    mkdirSync(f.path('retired/child'));
    const child = { GJ_CAPTURE_DIR: f.path('retired/child') };
    const marker = f.path('retired/.ghostjack-lock');
    chmodSync(marker, 0o400);
    await assert.rejects(
      f.bridge(undefined, child),
      /overlapping capture root/,
    );
    await parent.stop();
    chmodSync(f.path('retired'), 0o555);
    try {
      chmodSync(marker, 0);
      await assert.rejects(f.bridge(undefined, child), /EACCES/);
      chmodSync(marker, 0o400);
      const bridge = await f.bridge(undefined, child);
      assert.equal((await bridge.api('hello')).status, 200);
    } finally {
      chmodSync(f.path('retired'), 0o755);
    }
  },
);

test('72fffaa F9 a directory named like a recording survives first admission and sweep', async (t) => {
  const f = fixture(t);
  const dir = f.path('captures/rec-abcdef123456.mp4');
  mkdirSync(dir);
  await f.bridge();
  assert.ok(statSync(dir).isDirectory());
});

test('72fffaa F9 first admission recognizes only validated inactive reserved metadata', async (t) => {
  const f = fixture(t);
  const root = f.path('captures/agent-media');
  const child = await f.bridge(undefined, { GJ_CAPTURE_DIR: root });
  await assert.rejects(f.bridge(), /overlapping capture root/);
  await child.stop();
  const validation = join(root, '.ghostjack-validated');
  const proof = readFileSync(validation);
  rmSync(validation);
  await assert.rejects(f.bridge(), /unmarked captures/);
  writeFileSync(validation, 'ghostjack-admitted-v1 0 0\n');
  await assert.rejects(f.bridge(), /unmarked captures/);
  writeFileSync(validation, proof);
  const lock = join(root, '.ghostjack-lock');
  writeFileSync(lock, 'unknown contents');
  await assert.rejects(f.bridge(), /unmarked captures/);
  assert.equal(readFileSync(lock, 'utf8'), 'unknown contents');
  writeFileSync(lock, '');
  const unknown = join(root, 'owner-note');
  writeFileSync(unknown, 'keep');
  await assert.rejects(f.bridge(), /unmarked captures/);
  assert.equal(readFileSync(unknown, 'utf8'), 'keep');
  rmSync(unknown);
  await f.bridge();
  assert.equal(existsSync(root), false, 'startup swept the retired metadata');
});

test('72fffaa F10 accepted and refused path locks live and expire with the fixture', async (t) => {
  let namespace;
  await t.test('acquire, stop and refuse distinct roots', async (subtest) => {
    const f = fixture(subtest);
    namespace = f.path('ghostjack-capture-locks-' + process.getuid());
    const bridge = await f.bridge();
    await bridge.stop();
    mkdirSync(f.path('refused'));
    f.write('refused/rec-abcdef123456.mp4', 'legacy');
    await assert.rejects(
      f.bridge(undefined, { GJ_CAPTURE_DIR: f.path('refused') }),
      /unmarked captures/,
    );
    const lockNames = ['captures', 'refused'].map(
      (root) =>
        createHash('sha256')
          .update(realpathSync(f.path(root)))
          .digest('hex') + '.ghostjack-lock',
    );
    // The refused admission's election retired the stopped bridge's indexed
    // pair (finding 7). The refused root's own pair stays until the next
    // admission retires it.
    assert.deepEqual(
      readdirSync(namespace).sort(),
      ['admission', lockNames[1], lockNames[1] + '.owner'].sort(),
    );
  });
  assert.equal(existsSync(namespace), false);
});

test('Q1590 elections clean removed roots while preserving existing, held and unknown locks', async (t) => {
  const f = fixture(t);
  const locks = f.path('ghostjack-capture-locks-' + process.getuid());
  mkdirSync(locks, { mode: 0o700 });
  const seed = (root, record = `ghostjack-root-v1\n${root}`) => {
    const key = createHash('sha256').update(root).digest('hex');
    const file = join(locks, key + '.ghostjack-lock');
    writeFileSync(file, record);
    return file;
  };
  const dead = [0, 1, 2].map((i) => seed(f.path('removed-' + i)));
  mkdirSync(f.path('retained-root'));
  const existing = seed(f.path('retained-root'));
  const unknown = seed(f.path('unknown'), '');
  const mismatched = seed(
    f.path('mismatched'),
    `ghostjack-root-v1\n${f.path('different')}`,
  );
  const held = seed(f.path('held-removed'));
  const holder = spawn(
    'perl',
    [
      '-MFcntl=:flock',
      '-e',
      'open(my $fd, "+<", $ARGV[0]) or die $!; flock($fd, LOCK_EX | LOCK_NB) or die $!; $|=1; print "ready\\n"; <STDIN>;',
      held,
    ],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  );
  const closed = once(holder, 'close');
  try {
    await Promise.race([
      once(holder.stdout, 'data'),
      closed.then(() => assert.fail('fixture exited before locking the file')),
    ]);
    await f.bridge();
    for (const file of dead) assert.equal(existsSync(file), false);
    for (const file of [existing, held, unknown, mismatched])
      assert.equal(existsSync(file), true);
    holder.stdin.end();
    assert.deepEqual(await closed, [0, null]);
    await f.bridge(undefined, { GJ_CAPTURE_DIR: f.path('next') });
    assert.equal(
      existsSync(held),
      false,
      'an idle removed root is now retired',
    );
    for (const file of [existing, unknown, mismatched])
      assert.equal(existsSync(file), true);
  } finally {
    holder.kill('SIGKILL');
    await closed;
  }
});

test('Q1590 a refusal opening the volume lock records the root for cleanup after removal', async (t) => {
  const f = fixture(t);
  const root = realpathSync(f.path('captures'));
  mkdirSync(join(root, '.ghostjack-lock'));
  await assert.rejects(f.bridge(), /EISDIR/);
  const key = createHash('sha256').update(root).digest('hex');
  const locks = f.path('ghostjack-capture-locks-' + process.getuid());
  const file = join(locks, key + '.ghostjack-lock');
  assert.equal(readFileSync(file, 'utf8'), `ghostjack-root-v1\n${root}`);
  assert.equal(existsSync(file + '.owner'), false);
  await f.bridge(undefined, { GJ_CAPTURE_DIR: f.path('other') });
  assert.equal(existsSync(file), true, 'the refused root still exists');
  rmSync(root, { recursive: true });
  await f.bridge(undefined, { GJ_CAPTURE_DIR: f.path('last') });
  assert.equal(existsSync(file), false);
});

test('Q1595 children refused by an owning ancestor leave the path index unchanged', async (t) => {
  const f = fixture(t);
  await f.bridge();
  const locks = f.path('ghostjack-capture-locks-' + process.getuid());
  const before = readdirSync(locks).sort();
  for (const name of ['one', 'two', 'three']) {
    await assert.rejects(
      f.bridge(undefined, { GJ_CAPTURE_DIR: f.path('captures/' + name) }),
      /overlapping capture root is already owned/,
    );
  }
  assert.deepEqual(readdirSync(locks).sort(), before);
});

test('Q1590 cleanup bounds each election and drains a stale backlog over later elections', async (t) => {
  const f = fixture(t);
  const locks = f.path('ghostjack-capture-locks-' + process.getuid());
  mkdirSync(locks, { mode: 0o700 });
  const files = Array.from({ length: 40 }, (_, i) => {
    const root = f.path('removed-' + i);
    const key = createHash('sha256').update(root).digest('hex');
    const file = join(locks, key + '.ghostjack-lock');
    writeFileSync(file, `ghostjack-root-v1\n${root}`);
    return file;
  });
  for (const remaining of [24, 8, 0]) {
    await f.bridge(undefined, { GJ_CAPTURE_DIR: f.path('root-' + remaining) });
    assert.equal(files.filter((file) => existsSync(file)).length, remaining);
  }
});

test('72fffaa F11 fake camera yields during generation and awaits all five exits', async (t) => {
  const f = fixture(t);
  copyFileSync(
    new URL('tools/fake-camera.mjs', root),
    f.path('src/fake-camera.mjs'),
  );
  f.write(
    'encoder',
    '#!/bin/sh\nsleep 0.06\nfor out do :; done\nprintf done > "$out"\n',
  );
  chmodSync(f.path('encoder'), 0o755);
  const paths = await f.load('capture-paths.mjs');
  const release = await paths.ownCaptureRoot();
  try {
    const camera = await f.load('fake-camera.mjs', f.path('encoder'));
    let yielded = false;
    setImmediate(() => {
      yielded = true;
    });
    await camera.initialize();
    assert.equal(yielded, true, 'queued callback ran during initialization');
    for (const file of Object.values(camera.files))
      assert.equal(readFileSync(file, 'utf8'), 'done');
  } finally {
    release();
  }
});

test('72fffaa F11 the entire fake camera startup shares one encoder deadline', async (t) => {
  const f = fixture(t);
  copyFileSync(
    new URL('tools/fake-camera.mjs', root),
    f.path('src/fake-camera.mjs'),
  );
  f.write(
    'encoder',
    '#!/bin/sh\ncd "$(dirname "$0")" || exit 1\necho $$ >> pids\nexec sleep 0.2\n',
  );
  chmodSync(f.path('encoder'), 0o755);
  const paths = await f.load('capture-paths.mjs');
  const release = await paths.ownCaptureRoot();
  try {
    const camera = await f.load('fake-camera.mjs', f.path('encoder'));
    await assert.rejects(camera.initialize(500), /deadline/);
    const pids = readFileSync(f.path('pids'), 'utf8').trim().split('\n');
    assert.ok(pids.length >= 1 && pids.length < 5);
    for (const pid of pids)
      assert.throws(() => process.kill(Number(pid), 0), { code: 'ESRCH' });
  } finally {
    release();
  }
});

test('ae5c0ce F3 fake camera startup honors a 50 ms environment deadline', async (t) => {
  const f = fixture(t);
  copyFileSync(
    new URL('tools/fake-camera.mjs', root),
    f.path('src/fake-camera.mjs'),
  );
  f.write('encoder', '#!/bin/sh\nexec sleep 2\n');
  chmodSync(f.path('encoder'), 0o755);
  const paths = await f.load('capture-paths.mjs');
  const release = await paths.ownCaptureRoot();
  const previous = process.env.GJ_FAKE_CAMERA_STARTUP_MS;
  try {
    process.env.GJ_FAKE_CAMERA_STARTUP_MS = '50';
    const camera = await f.load('fake-camera.mjs', f.path('encoder'));
    const started = performance.now();
    await assert.rejects(camera.initialize(), (error) => {
      assert.equal(error.message, 'fake camera startup deadline exceeded');
      assert.equal(error.cause.killed, true);
      assert.equal(error.cause.signal, 'SIGKILL');
      return true;
    });
    const elapsed = performance.now() - started;
    assert.ok(elapsed >= 45 && elapsed < 1500, `elapsed: ${elapsed} ms`);
    t.diagnostic(`50 ms startup override: deadline error after ${elapsed} ms`);
  } finally {
    if (previous === undefined) delete process.env.GJ_FAKE_CAMERA_STARTUP_MS;
    else process.env.GJ_FAKE_CAMERA_STARTUP_MS = previous;
    release();
  }
});

test('ae5c0ce F3 fake camera validates startup overrides and preserves explicit timeouts', async (t) => {
  const f = fixture(t);
  copyFileSync(
    new URL('tools/fake-camera.mjs', root),
    f.path('src/fake-camera.mjs'),
  );
  const paths = await f.load('capture-paths.mjs');
  const release = await paths.ownCaptureRoot();
  const previous = process.env.GJ_FAKE_CAMERA_STARTUP_MS;
  const timeouts = [];
  const original = childProcess.execFile;
  // A plain replacement avoids execFile's custom promisify implementation.
  childProcess.execFile = (_cmd, _args, options, done) => {
    timeouts.push(options.timeout);
    done(null, '', '');
  };
  syncBuiltinESMExports();
  try {
    const camera = await f.load('fake-camera.mjs');
    for (const [value, explicit, expected] of [
      [undefined, undefined, 30_000],
      ['', undefined, 30_000],
      ['invalid', undefined, 30_000],
      ['0', undefined, 30_000],
      ['-1', undefined, 30_000],
      ['Infinity', undefined, 30_000],
      ['NaN', undefined, 30_000],
      ['60000', undefined, 60_000],
      ['60000', 500, 500],
    ]) {
      if (value === undefined) delete process.env.GJ_FAKE_CAMERA_STARTUP_MS;
      else process.env.GJ_FAKE_CAMERA_STARTUP_MS = value;
      timeouts.length = 0;
      await camera.initialize(explicit);
      assert.equal(timeouts.length, 5);
      assert.ok(timeouts[0] > expected - 100, `override: ${value}`);
      assert.ok(
        timeouts.every((timeout) => timeout > 0 && timeout <= expected),
      );
    }
  } finally {
    childProcess.execFile = original;
    syncBuiltinESMExports();
    if (previous === undefined) delete process.env.GJ_FAKE_CAMERA_STARTUP_MS;
    else process.env.GJ_FAKE_CAMERA_STARTUP_MS = previous;
    release();
  }
});

test('ae5c0ce F3 fake camera reinitializes after shutdown and serves fresh media', async (t) => {
  const f = fixture(t);
  copyFileSync(
    new URL('tools/fake-camera.mjs', root),
    f.path('src/fake-camera.mjs'),
  );
  f.write('encoder', '#!/bin/sh\nfor out do :; done\nprintf done > "$out"\n');
  chmodSync(f.path('encoder'), 0o755);
  const paths = await f.load('capture-paths.mjs');
  const release = await paths.ownCaptureRoot();
  const camera = await f.load('fake-camera.mjs', f.path('encoder'));
  try {
    await camera.initialize();
    await camera.shutdown();
    for (const file of Object.values(camera.files)) rmSync(file);
    await camera.initialize();
    for (const file of Object.values(camera.files))
      assert.equal(readFileSync(file, 'utf8'), 'done');
    assert.equal((await camera.snapshot()).toString(), 'done');
    assert.equal((await camera.snapshot('p1')).toString(), 'done');
    assert.equal(readFileSync(await camera.streamUrl(), 'utf8'), 'done');
  } finally {
    await camera.shutdown();
    release();
  }
});

test('72fffaa F11 the bridge serves startup status and reaps the fake encoder on shutdown', async (t) => {
  const f = fixture(t);
  copyFileSync(
    new URL('tools/fake-camera.mjs', root),
    f.path('src/fake-camera.mjs'),
  );
  f.write(
    'encoder',
    '#!/bin/sh\ncd "$(dirname "$0")" || exit 1\necho $$ >> pids\nexec sleep 1\n',
  );
  chmodSync(f.path('encoder'), 0o755);
  let exit;
  let status;
  await assert.rejects(
    f.bridge(
      f.path('encoder'),
      {
        GJ_FAKE_CAMERA: f.path('src/fake-camera.mjs'),
      },
      async ({ child, url }) => {
        await until(
          () =>
            existsSync(f.path('pids')) &&
            readFileSync(f.path('pids'), 'utf8').trim(),
        );
        exit = once(child, 'close');
        status = (
          await fetch(url + '/api/hello', { signal: AbortSignal.timeout(2000) })
        ).status;
        child.kill('SIGTERM');
      },
    ),
    /bridge exited before readiness/,
  );
  assert.equal(status, 503);
  assert.deepEqual(await exit, [0, null]);
  const pid = readFileSync(f.path('pids'), 'utf8').trim();
  assert.match(pid, /^\d+$/, 'only one encoder started');
  assert.throws(() => process.kill(Number(pid), 0), { code: 'ESRCH' });
});

test('72fffaa F1 refused starts and empty old locks never establish validation', async (t) => {
  const f = fixture(t);
  const file = 'captures/rec-abcdef123456.mp4';
  const lock = f.path('captures/.ghostjack-lock');
  const validation = f.path('captures/.ghostjack-validated');
  f.write(file, 'legacy');
  // An old empty marker is ambiguous, including after a routine refusal.
  f.write('captures/.ghostjack-lock', '');
  const inode = statSync(lock).ino;
  for (let i = 0; i < 2; i++) {
    await assert.rejects(f.bridge(), /unmarked captures/);
    assert.equal(readFileSync(f.path(file), 'utf8'), 'legacy');
    assert.equal(existsSync(validation), false);
    assert.equal(statSync(lock).ino, inode);
  }
  rmSync(f.path(file));
  await f.bridge();
  assert.equal(statSync(lock).ino, inode, 'flock inode stays stable');
  assert.equal(statSync(lock).size, 0, 'validation is separate from flock');
  const identity = statSync(f.path('captures'), { bigint: true });
  assert.equal(
    readFileSync(validation, 'utf8'),
    `ghostjack-admitted-v1 ${identity.dev} ${identity.ino}\n`,
  );
});

for (const interruption of ['error', 'SIGKILL']) {
  test(`72fffaa F1 interrupted validation publication (${interruption}) cannot license recovery`, async (t) => {
    const f = fixture(t);
    f.write(
      'interrupt-validation.cjs',
      `
      const fs = require('node:fs');
      const sync = fs.fsyncSync;
      fs.fsyncSync = function(fd) {
        if (fs.fstatSync(fd).isFile()) {
          ${interruption === 'SIGKILL' ? "process.kill(process.pid, 'SIGKILL');" : "throw new Error('interrupted validation sync');"}
        }
        return sync(fd);
      };
      require('node:module').syncBuiltinESMExports();`,
    );
    const attempt = childProcess.spawnSync(
      process.execPath,
      [
        '--require',
        f.path('interrupt-validation.cjs'),
        '--input-type=module',
        '-e',
        "import {ownCaptureRoot} from './src/capture-paths.mjs'; await ownCaptureRoot()",
      ],
      {
        cwd: f.path('.'),
        env: { ...process.env, ...f.env },
        encoding: 'utf8',
        timeout: 5000,
      },
    );
    if (interruption === 'SIGKILL') assert.equal(attempt.signal, 'SIGKILL');
    else {
      assert.equal(attempt.status, 1);
      assert.match(attempt.stderr, /interrupted validation sync/);
    }
    assert.equal(existsSync(f.path('captures/.ghostjack-validated')), false);
    const lock = statSync(f.path('captures/.ghostjack-lock')).ino;
    // Bytes arriving after an incomplete first admission remain legacy bytes.
    f.write('captures/rec-abcdef123456.mp4', 'legacy');
    for (let i = 0; i < 2; i++)
      await assert.rejects(f.bridge(), /unmarked captures/);
    assert.equal(
      readFileSync(f.path('captures/rec-abcdef123456.mp4'), 'utf8'),
      'legacy',
    );
    assert.equal(statSync(f.path('captures/.ghostjack-lock')).ino, lock);
  });
}

test('72fffaa F1 completed validation survives recovery and a refused rescan', async (t) => {
  const f = fixture(t);
  const first = await f.bridge();
  const lock = statSync(f.path('captures/.ghostjack-lock')).ino;
  const validation = readFileSync(f.path('captures/.ghostjack-validated'));
  f.write('captures/rec-abcdef123456.mp4', 'orphan');
  await first.stop('SIGKILL');
  // Inject an inspection failure without depending on the test user's uid.
  f.write(
    'refuse-scan.cjs',
    `
    require('node:fs').promises.opendir = async () => {
      throw new Error('interrupted recovery scan');
    };
    require('node:module').syncBuiltinESMExports();`,
  );
  await assert.rejects(
    f.bridge(undefined, {
      NODE_OPTIONS: `--require "${f.path('refuse-scan.cjs')}"`,
    }),
    /interrupted recovery scan/,
  );
  assert.equal(
    readFileSync(f.path('captures/rec-abcdef123456.mp4'), 'utf8'),
    'orphan',
  );
  assert.deepEqual(
    readFileSync(f.path('captures/.ghostjack-validated')),
    validation,
  );
  await f.bridge();
  assert.equal(existsSync(f.path('captures/rec-abcdef123456.mp4')), false);
  assert.equal(statSync(f.path('captures/.ghostjack-lock')).ino, lock);
  assert.deepEqual(
    readFileSync(f.path('captures/.ghostjack-validated')),
    validation,
  );
});

test('72fffaa F2 rename and replacement keep the current owner on its acquired inode', async (t) => {
  const f = fixture(t);
  const root = f.path('captures/nested');
  const first = await f.bridge(undefined, { GJ_CAPTURE_DIR: root });
  const identity = statSync(root);
  const id = await finishRecording(first.api);
  const original = await recordingBytes(first.api, id);
  renameSync(root, f.path('moved'));
  mkdirSync(root);
  assert.notEqual(statSync(root).ino, identity.ino);
  assert.equal(statSync(f.path('moved')).ino, identity.ino);
  const name = `rec-${id}.mp4`;
  const replacement = Buffer.alloc(original.length, 17);
  writeFileSync(join(root, name), replacement);
  mkdirSync(join(root, 'agent-media'));
  writeFileSync(join(root, 'agent-media/owner.wav'), 'replacement audio');
  assert.deepEqual(await recordingBytes(first.api, id), original);
  const next = await finishRecording(first.api);
  assert.deepEqual(readFileSync(f.path(`moved/rec-${next}.mp4`)), original);
  // An ancestor of the replacement cannot redirect the old owner's media.
  const parent = await f.bridge();
  await finishRecording(parent.api);
  assert.deepEqual(await recordingBytes(first.api, id), original);
  assert.deepEqual(await first.stop(), [0, null]);
  assert.equal(existsSync(f.path('moved/' + name)), false);
  assert.equal(existsSync(f.path(`moved/rec-${next}.mp4`)), false);
  assert.deepEqual(readFileSync(join(root, name)), replacement);
  assert.equal(
    readFileSync(join(root, 'agent-media/owner.wav'), 'utf8'),
    'replacement audio',
  );
});

for (const operation of ['capture', 'record sweep', 'media sweep']) {
  test(`72fffaa F2 current owner rejects a changed inode before ${operation}`, async (t) => {
    const f = fixture(t);
    const paths = await f.load('capture-paths.mjs');
    const release = await paths.ownCaptureRoot();
    t.after(release);
    const rec = await f.load('record.mjs');
    const media = await f.load('media.mjs');
    const identity = statSync(f.path('captures'));
    renameSync(f.path('captures'), f.path('moved'));
    mkdirSync(f.path('captures'));
    const acquired = statSync(paths.CAPTURE_DIR);
    assert.equal(acquired.dev, identity.dev);
    assert.equal(acquired.ino, identity.ino);
    assert.notEqual(acquired.ino, statSync(f.path('captures')).ino);
    for (const dir of ['captures', 'moved']) {
      f.write(`${dir}/rec-abcdef123456.mp4`, dir);
      mkdirSync(f.path(dir + '/agent-media'));
      f.write(dir + '/agent-media/owner.wav', dir);
    }
    // Model a failed inode-bound lookup: the current owner must check its
    // permission too, even when no duplicate process attempts admission.
    const stat = fs.statSync;
    t.mock.method(fs, 'statSync', (path, ...args) =>
      stat(path === paths.CAPTURE_DIR ? f.path('captures') : path, ...args),
    );
    syncBuiltinESMExports();
    try {
      if (operation === 'capture')
        await assert.rejects(paths.captureDirectory(), /identity changed/);
      else
        assert.throws(
          operation === 'record sweep' ? rec.sweep : media.sweep,
          /identity changed/,
        );
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
    for (const dir of ['captures', 'moved']) {
      assert.equal(
        readFileSync(f.path(`${dir}/rec-abcdef123456.mp4`), 'utf8'),
        dir,
      );
      assert.equal(
        readFileSync(f.path(dir + '/agent-media/owner.wav'), 'utf8'),
        dir,
      );
    }
  });
}

test('GJR-08 review F1 death during first validation cannot admit legacy bytes on retry', async (t) => {
  const f = fixture(t);
  f.write('captures/rec-abcdef123456.mp4', 'legacy');
  // Interrupt the first listing after the owner has acquired its volume flock.
  f.write(
    'interrupt.cjs',
    `
    const fs = require('node:fs');
    for (const [api, name] of [[fs, 'readdirSync'], [fs.promises, 'opendir']]) {
      const original = api[name];
      api[name] = function(dir, ...args) {
        if (fs.existsSync(dir + '/.ghostjack-lock')) process.kill(process.pid, 'SIGKILL');
        return original.call(this, dir, ...args);
      };
    }
    require('node:module').syncBuiltinESMExports();`,
  );
  const killed = childProcess.spawnSync(
    process.execPath,
    [
      '--require',
      f.path('interrupt.cjs'),
      '--input-type=module',
      '-e',
      "import {ownCaptureRoot} from './src/capture-paths.mjs'; await ownCaptureRoot()",
    ],
    {
      cwd: f.path('.'),
      env: { ...process.env, ...f.env },
      timeout: 5000,
    },
  );
  assert.equal(killed.signal, 'SIGKILL');
  assert.ok(existsSync(f.path('captures/.ghostjack-lock')));
  for (let i = 0; i < 2; i++)
    await assert.rejects(f.bridge(), /unmarked captures/);
  assert.equal(
    readFileSync(f.path('captures/rec-abcdef123456.mp4'), 'utf8'),
    'legacy',
  );
});

for (const replaced of ['mount/captures', 'mount']) {
  test(`GJR-08 review F3 replacing ${replaced} preserves both directories' recording bytes`, async (t) => {
    const f = fixture(t);
    const root = f.path('mount/captures');
    const first = await f.bridge(undefined, { GJ_CAPTURE_DIR: root });
    const id = await finishRecording(first.api);
    const original = await recordingBytes(first.api, id);
    const replacement = f.path('replacement');
    const other =
      replaced === 'mount' ? join(replacement, 'captures') : replacement;
    mkdirSync(other, { recursive: true });
    const name = `rec-${id}.mp4`;
    writeFileSync(join(other, name), Buffer.alloc(original.length, 17));
    renameSync(f.path(replaced), f.path('moved'));
    symlinkSync(replacement, f.path(replaced));
    assert.ok(
      (await recordingBytes(first.api, id)).equals(original),
      'download must come from the acquired directory',
    );
    const next = await finishRecording(first.api);
    const moved =
      replaced === 'mount' ? f.path('moved/captures') : f.path('moved');
    assert.deepEqual(readFileSync(join(moved, `rec-${next}.mp4`)), original);
    assert.deepEqual(await first.stop(), [0, null]);
    assert.equal(existsSync(join(moved, name)), false);
    assert.equal(existsSync(join(moved, `rec-${next}.mp4`)), false);
    assert.deepEqual(readdirSync(other), [name]);
    assert.deepEqual(
      readFileSync(join(other, name)),
      Buffer.alloc(original.length, 17),
    );
  });
}

test('GJR-08 review F3 a deleted root requires fresh admission before a new recording', async (t) => {
  const f = fixture(t);
  const { api } = await f.bridge();
  const old = await finishRecording(api);
  const name = `rec-${old}.mp4`;
  rmSync(f.path('captures'), { recursive: true });
  mkdirSync(f.path('captures'));
  f.write('captures/' + name, 'legacy');
  const start = () => api('record/scoped/start', {});
  const refused = await start();
  assert.equal(refused.status, 502);
  assert.match((await refused.json()).error, /unmarked captures/);
  assert.equal((await api('record/' + old)).status, 404);
  assert.equal(readFileSync(f.path('captures/' + name), 'utf8'), 'legacy');
  rmSync(f.path('captures/' + name));
  await finishRecording(api);
  // Old job paths cannot revive when the new directory starts accepting jobs.
  f.write('captures/' + name, 'unrelated');
  assert.equal((await api('record/' + old)).status, 404);
});

test(
  '72fffaa F7 an unreadable unrelated archive permits first admission and orphan recovery',
  { skip: process.getuid() === 0 },
  async (t) => {
    const f = fixture(t);
    const archive = f.path('captures/archive');
    mkdirSync(archive, { mode: 0o000 });
    mkdirSync(f.path('locks'));
    const start = () =>
      f.bridge(undefined, { GJ_LOCK_PARENT: f.path('locks') });
    try {
      const first = await start();
      f.write('captures/rec-abcdef123456.mp4', 'orphan');
      await first.stop('SIGKILL');
      await start();
      assert.equal(existsSync(f.path('captures/rec-abcdef123456.mp4')), false);
      assert.equal(statSync(archive).mode & 0o777, 0);
    } finally {
      chmodSync(archive, 0o700);
    }
  },
);

test('GJR-08 review F5 simultaneous parent and child admissions elect exactly one owner', async (t) => {
  const f = fixture(t);
  for (let i = 0; i < 24; i++) {
    const parent = f.path('pair-' + i);
    const contenders = [parent, join(parent, 'nested')].map((dir) =>
      rootContender(t, f, dir),
    );
    await until(() => contenders.every((c) => c.messages.includes('entered')));
    for (const c of contenders) c.child.send('acquire');
    await until(() =>
      contenders.every(
        (c) => c.messages.includes('owned') || c.child.exitCode !== null,
      ),
    );
    const winners = contenders.filter((c) => c.messages.includes('owned'));
    assert.equal(
      winners.length,
      1,
      contenders.map((c) => c.error()).join('\n'),
    );
    const loser = contenders.find((c) => c !== winners[0]);
    assert.deepEqual(await loser.closed, [1, null]);
    assert.match(loser.error(), /overlapping capture root.*owned/);
    winners[0].child.send('release');
    assert.deepEqual(await winners[0].closed, [0, null]);
  }
});

test('72fffaa F7 unrelated archives and retired roots cost no extra listings or flock helpers', async (t) => {
  const f = fixture(t);
  mkdirSync(f.path('locks'));
  f.write(
    'cost.cjs',
    `
    const fs = require('node:fs');
    const cp = require('node:child_process');
    const cost = global.cost = { listings: 0, helpers: 0 };
    for (const [api, name] of [[fs, 'readdirSync'], [fs.promises, 'opendir']]) {
      const original = api[name];
      api[name] = function(...args) {
        if (cost.listings++ === 0) setImmediate(() => { cost.yielded = true; });
        return original.apply(this, args);
      };
    }
    const spawn = cp.spawn;
    cp.spawn = function(command, ...args) {
      if (command === 'perl') cost.helpers++;
      return spawn.call(this, command, ...args);
    };
    require('node:module').syncBuiltinESMExports();
    `,
  );
  const measure = (root) => {
    const child = childProcess.spawnSync(
      process.execPath,
      [
        '--require',
        f.path('cost.cjs'),
        '--input-type=module',
        '-e',
        "import {ownCaptureRoot} from './src/capture-paths.mjs'; const release = await ownCaptureRoot(); release(); console.log(JSON.stringify(global.cost))",
      ],
      {
        cwd: f.path('.'),
        env: {
          ...process.env,
          GJ_LOCK_PARENT: f.path('locks'),
          GJ_CAPTURE_DIR: root,
        },
        encoding: 'utf8',
        timeout: 10000,
      },
    );
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  };
  const empty = measure(f.path('empty'));
  mkdirSync(f.path('captures/' + 'd/'.repeat(128)), { recursive: true });
  for (let i = 0; i < 512; i++) mkdirSync(f.path('captures/wide-' + i));
  const archive = measure(f.path('captures'));
  for (let i = 0; i < 32; i++) measure(f.path('history/retired-' + i));
  const retired = measure(f.path('history'));
  assert.deepEqual({ archive, retired }, { archive: empty, retired: empty });
  assert.equal(archive.yielded, true);
  t.diagnostic(
    `ownership cost per scenario: ${empty.listings} capture listing(s), ${empty.helpers} Perl helpers`,
  );
});

for (const version of ['indexed', '68fb063']) {
  test(`72fffaa F7 a moved ${version} owner still excludes its new parent`, async (t) => {
    const f = fixture(t);
    const source = 'src/capture-paths.mjs';
    const before = f.path('active');
    mkdirSync(f.path('locks'));
    // The older bridge still locates its index through TMPDIR.
    const env = { TMPDIR: f.path('locks'), GJ_LOCK_PARENT: f.path('locks') };
    if (version !== 'indexed')
      f.write(
        source,
        // The old module predates the shared recording-name export.
        execFileSync('git', ['show', version + ':' + source], {
          cwd: root,
        }).toString() +
          '\nexport const isCaptureFile = (entry) => entry.isFile() && /^(?:rec-[0-9a-f]{12}\\.mp4|agent-[0-9a-f]{12}\\.(?:mp4|wav|m4a))$/.test(entry.name);\n',
      );
    const first = await f.bridge(undefined, { ...env, GJ_CAPTURE_DIR: before });
    f.write(source, read(source));
    const id = await finishRecording(first.api);
    const bytes = await recordingBytes(first.api, id);
    renameSync(before, f.path('captures/archive'));
    const other = await duplicateOnFreePort(first, {
      ...env,
      GJ_CAPTURE_DIR: f.path('captures'),
    });
    assert.equal(other.status, 1);
    assert.match(other.stderr, /overlapping capture root.*owned/);
    assert.deepEqual(await recordingBytes(first.api, id), bytes);
    await first.stop('SIGKILL');
    await f.bridge(undefined, env);
  });
}

test('GJR-08 review F6 ownership yields while scanning a deep and wide archive', async (t) => {
  const f = fixture(t);
  mkdirSync(f.path('captures/' + 'd/'.repeat(96)), { recursive: true });
  for (let i = 0; i < 512; i++) mkdirSync(f.path('captures/wide-' + i));
  f.write(
    'observe.cjs',
    `
    const fs = require('node:fs');
    let queued = false;
    for (const [api, name] of [[fs, 'readdirSync'], [fs.promises, 'opendir']]) {
      const original = api[name];
      api[name] = function(dir, ...args) {
        if (!queued && fs.existsSync(dir + '/wide-0')) {
          queued = true;
          setImmediate(() => { global.turnDuringScan = true; });
        }
        return original.call(this, dir, ...args);
      };
    }
    require('node:module').syncBuiltinESMExports();`,
  );
  const result = childProcess.spawnSync(
    process.execPath,
    [
      '--require',
      f.path('observe.cjs'),
      '--input-type=module',
      '-e',
      "import {ownCaptureRoot} from './src/capture-paths.mjs'; const release = await ownCaptureRoot(); console.log(global.turnDuringScan); release();",
    ],
    {
      cwd: f.path('.'),
      env: { ...process.env, ...f.env },
      encoding: 'utf8',
      timeout: 10000,
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'true');
});

test('GJR-08 review F6 an exhausted scan budget refuses startup before cleanup', async (t) => {
  const f = fixture(t);
  // Use a small budget in the disposable bridge to exercise its exact boundary.
  const source = read('src/capture-paths.mjs');
  f.write(
    'src/capture-paths.mjs',
    source.replace('SCAN_ENTRY_LIMIT = 100_000', 'SCAN_ENTRY_LIMIT = 4'),
  );
  for (const name of ['a', 'b']) f.write('captures/' + name, 'archive');
  const first = await f.bridge(); // a, b and the volume lock; then validation
  await first.stop('SIGKILL');
  f.write('captures/rec-abcdef123456.mp4', 'orphan');
  await assert.rejects(f.bridge(), /ownership scan exceeded 4 entries/);
  assert.equal(
    readFileSync(f.path('captures/rec-abcdef123456.mp4'), 'utf8'),
    'orphan',
  );
  rmSync(f.path('captures/b'));
  await f.bridge();
  assert.equal(existsSync(f.path('captures/rec-abcdef123456.mp4')), false);
});

test('72fffaa F7 a stalled directory inspection reaches its deadline before validation', async (t) => {
  const f = fixture(t);
  f.write(
    'src/capture-paths.mjs',
    read('src/capture-paths.mjs').replace(
      'ADMISSION_TIMEOUT_MS = 10_000',
      'ADMISSION_TIMEOUT_MS = 500',
    ),
  );
  f.write(
    'stall.cjs',
    `
    require('node:fs').promises.opendir = () => new Promise(() => {});
    require('node:module').syncBuiltinESMExports();
  `,
  );
  await assert.rejects(
    f.bridge(
      undefined,
      {
        NODE_OPTIONS: `--require "${f.path('stall.cjs')}"`,
      },
      undefined,
      2500,
    ),
    /capture ownership inspection timed out/,
  );
  assert.equal(existsSync(f.path('captures/.ghostjack-validated')), false);
  await f.bridge();
});

test('Q1589 the default lock namespace ignores the bridge TMPDIR', (t) => {
  const f = fixture(t);
  const env = { ...process.env, ...f.env };
  delete env.GJ_LOCK_PARENT;
  // Stop each process at mkdir so the default probe never enters a live index.
  const probe = `
    import { ownCaptureRoot } from './src/capture-paths.mjs';
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    fs.mkdirSync = (path) => { fs.writeSync(1, path); process.exit(0); };
    syncBuiltinESMExports();
    await ownCaptureRoot();
  `;
  for (const tmp of [f.env.TMPDIR, mkdtempSync(f.path('other-tmp-'))]) {
    const directory = execFileSync(
      process.execPath,
      ['--input-type=module', '-e', probe],
      {
        cwd: f.path('.'),
        env: { ...env, TMPDIR: tmp },
        encoding: 'utf8',
      },
    );
    assert.equal(directory, '/tmp/ghostjack-capture-locks-' + process.getuid());
  }
});

async function holdElection(t, f) {
  const locks = f.path('ghostjack-capture-locks-' + process.getuid());
  const holder = spawn(
    'perl',
    [
      '-MFcntl=:flock',
      '-e',
      'open(my $f, ">>", $ARGV[0]) or die $!; flock($f, LOCK_EX) or die $!; $| = 1; print "ready"; <STDIN>;',
      join(locks, 'admission'),
    ],
    { stdio: ['pipe', 'pipe', 'inherit'] },
  );
  const closed = once(holder, 'close');
  t.after(() => {
    holder.stdin.end();
    return closed;
  });
  await Promise.race([
    once(holder.stdout, 'data'),
    closed.then(() =>
      assert.fail('fixture exited before locking the election'),
    ),
  ]);
  return async () => {
    holder.stdin.end();
    await closed;
  };
}

test('ae5c0ce F1 / Q1589 bridges with different TMPDIRs time out on the same election at startup and re-admission', async (t) => {
  const f = fixture(t);
  const otherTmp = mkdtempSync(f.path('other-tmp-'));
  const waitMs = 500;
  const bridge = await f.bridge(undefined, {
    GJ_ADMISSION_WAIT_MS: String(waitMs),
  });
  const release = await holdElection(t, f);
  const start = performance.now();
  await assert.rejects(
    f.bridge(
      undefined,
      {
        TMPDIR: otherTmp,
        GJ_CAPTURE_DIR: f.path('other'),
        GJ_ADMISSION_WAIT_MS: String(waitMs),
      },
      undefined,
      2500,
    ),
    /another capture admission attempt appears stuck/,
  );
  const startupMs = performance.now() - start;
  assert.ok(
    startupMs >= waitMs && startupMs < 2500,
    `startup: ${startupMs} ms`,
  );
  rmSync(f.path('captures'), { recursive: true });
  mkdirSync(f.path('captures'));
  const reentry = performance.now();
  const response = await bridge.api(
    'record/scoped/start',
    {},
    AbortSignal.timeout(2500),
  );
  assert.equal(response.status, 502);
  assert.match(
    (await response.json()).error,
    /another capture admission attempt appears stuck/,
  );
  const reentryMs = performance.now() - reentry;
  assert.ok(
    reentryMs >= waitMs && reentryMs < 2500,
    `re-entry: ${reentryMs} ms`,
  );
  await release();
  const resumed = performance.now();
  await finishRecording(bridge.api);
  assert.ok(performance.now() - resumed < 4000);
});

test('ae5c0ce F1 / Q1594 a waiting recording starts after the election holder releases', async (t) => {
  const f = fixture(t);
  const bridge = await f.bridge(undefined, { GJ_ADMISSION_WAIT_MS: '2000' });
  rmSync(f.path('captures'), { recursive: true });
  mkdirSync(f.path('captures'));
  const release = await holdElection(t, f);
  // Signal only after the real nonblocking flock reports contention.
  f.write(
    'src/capture-owners.pl',
    read('src/capture-owners.pl') +
      `
END {
    if ($ARGV[0] eq 'try' && $? == 73) {
        open(my $busy, '>', 'election-busy') or die $!;
    }
}
`,
  );
  const [response] = await Promise.all([
    bridge.api('record/scoped/start', {}, AbortSignal.timeout(4000)),
    until(() => existsSync(f.path('election-busy'))).then(release),
  ]);
  assert.equal(response.status, 202, await response.text());
  assert.ok(existsSync(f.path('captures/.ghostjack-validated')));
});

test('Q1593 an oversized admission wait expires at the election ceiling', async (t) => {
  const f = fixture(t);
  // Scale down the ceiling in the disposable bridge so we can wait it out.
  const ceiling = 1000;
  f.write(
    'src/capture-paths.mjs',
    read('src/capture-paths.mjs').replace(
      'MAX_ELECTION_WAIT_MS = 2_147_483_647',
      'MAX_ELECTION_WAIT_MS = ' + ceiling,
    ),
  );
  mkdirSync(f.path('ghostjack-capture-locks-' + process.getuid()), {
    mode: 0o700,
  });
  await holdElection(t, f);
  const start = performance.now();
  await assert.rejects(
    f.bridge(
      undefined,
      { GJ_ADMISSION_WAIT_MS: '3000000000' },
      undefined,
      2500,
    ),
    /bridge exited before readiness:.*another capture admission attempt appears stuck/s,
  );
  const elapsed = Math.round(performance.now() - start);
  t.diagnostic(`contended bridge startup took ${elapsed} ms`);
  assert.ok(elapsed >= ceiling, `bridge exited after only ${elapsed} ms`);
});

test('Q1591 REC can retry a timed-out admission without requesting a stale stream', async (t) => {
  const f = fixture(t);
  for (const file of ['record.js', 'tape.js'])
    f.write('web/' + file, read('web/' + file));
  f.write('web/index.html', '<!doctype html><title>REC fixture</title>');
  f.write('recording', '');
  const { api, url } = await f.bridge();
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(url);
  rmSync(f.path('captures'), { recursive: true });
  mkdirSync(f.path('captures'));
  const release = await holdElection(t, f);
  const released = sleep(17000).then(release);
  const events = await page.evaluate(async () => {
    const { createRecorder } = await import('/record.js');
    const events = [];
    const start = performance.now();
    const log = (event) =>
      events.push([event, Math.round(performance.now() - start)]);
    const recorder = createRecorder({
      api: async (path, options) => {
        try {
          const r = await fetch(path, {
            ...options,
            headers: { Authorization: 'Bearer offline-test' },
          });
          log(path + ' ' + r.status);
          return r;
        } catch (error) {
          log(path + ' ' + error.name);
          throw error;
        }
      },
      isLive: () => false,
      on: { error: log, start: log, tick() {} },
    });
    await recorder.start();
    await recorder.start();
    return events;
  });
  await released;
  await until(() => existsSync(f.path('captures/.ghostjack-validated')));
  const { recording } = await (await api('record')).json();
  const streams = statSync(f.path('stream-request')).size;
  t.diagnostic(
    JSON.stringify({ events, streams, status: recording?.status ?? null }),
  );
  assert.deepEqual(
    events.map(([event]) => event),
    [
      '/api/record/scoped/start TimeoutError',
      '/api/record/reconcile 200',
      'the bridge cannot record; go live first to record in the browser',
      '/api/record/scoped/start 202',
      'bridge',
    ],
  );
  assert.equal(recording?.status, 'recording');
  assert.equal(streams, 1);
});

test('Q1592 admission completes while a helper descendant holds stderr open', async (t) => {
  const f = fixture(t);
  f.write('arm-stderr-holder', '');
  // Instrument just the first election probe. The descendant keeps stderr,
  // drops the election fd and waits until the test releases it.
  f.write(
    'src/capture-owners.pl',
    `use POSIX ();
if ($ARGV[0] eq 'try' && rename('arm-stderr-holder', 'holding-stderr')) {
    my $pid = fork() // die "fork: $!";
    if ($pid == 0) {
        POSIX::close(3);
        select(undef, undef, undef, 0.1) while -e 'holding-stderr';
        exit 0;
    }
}
` + read('src/capture-owners.pl'),
  );
  try {
    await f.bridge(
      undefined,
      { GJ_ADMISSION_WAIT_MS: '1000' },
      undefined,
      3000,
    );
    assert.ok(existsSync(f.path('holding-stderr')));
    assert.ok(existsSync(f.path('captures/.ghostjack-validated')));
  } finally {
    rmSync(f.path('holding-stderr'), { force: true });
  }
});

test('Q1592 a failing helper retains its first 4096 diagnostic bytes', async (t) => {
  const f = fixture(t);
  f.write('src/capture-owners.pl', 'print STDERR "\\xc3\\xa9" x 3000; exit 1;');
  const paths = await f.load('capture-paths.mjs');
  await assert.rejects(paths.ownCaptureRoot(), (error) => {
    const prefix = 'capture ownership flock failed: ';
    assert.ok(error.message.startsWith(prefix));
    const diagnostic = error.message.slice(prefix.length);
    assert.equal(Buffer.byteLength(diagnostic), 4096);
    assert.equal(diagnostic, 'é'.repeat(2048));
    return true;
  });
});

test('ae5c0ce F1 a stalled election probe is killed and reaped', async (t) => {
  const f = fixture(t);
  mkdirSync(f.path('bin'));
  writeFileSync(
    f.path('bin/perl'),
    `#!/bin/sh\necho $$ > "$TMPDIR/probe-pid"\nexec sleep 30\n`,
    { mode: 0o755 },
  );
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { ownCaptureRoot } from './src/capture-paths.mjs';
    import { readFileSync } from 'node:fs';
    try { await ownCaptureRoot(); process.exitCode = 1; }
    catch (error) {
      console.log(error.message);
      const pid = Number(readFileSync(process.env.TMPDIR + '/probe-pid', 'utf8'));
      try { process.kill(pid, 0); console.log('probe still alive'); process.exitCode = 1; }
      catch (error) { if (error.code !== 'ESRCH') throw error; console.log('probe reaped'); }
    }
  `,
    ],
    {
      cwd: f.path('.'),
      env: {
        ...process.env,
        ...f.env,
        PATH: f.path('bin') + ':' + process.env.PATH,
        GJ_ADMISSION_WAIT_MS: '500',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let output = '';
  child.stdout.on('data', (data) => (output += data));
  const timer = setTimeout(() => child.kill('SIGKILL'), 2500);
  const result = await once(child, 'close');
  clearTimeout(timer);
  assert.deepEqual(result, [0, null]);
  assert.match(output, /another capture admission attempt appears stuck/);
  assert.match(output, /probe reaped/);
});

test('GJR-08 review F7 parent traversal after a symlink cannot select the lexical root', async (t) => {
  const f = fixture(t);
  mkdirSync(f.path('volume/sub'), { recursive: true });
  mkdirSync(f.path('volume/captures'));
  symlinkSync(f.path('volume/sub'), f.path('mounted'));
  const bridge = await f.bridge(undefined, {
    GJ_CAPTURE_DIR: f.path('mounted') + '/../captures',
  });
  const id = await finishRecording(bridge.api);
  assert.deepEqual(readdirSync(f.path('captures')), []);
  assert.ok(existsSync(f.path(`volume/captures/rec-${id}.mp4`)));
  await assert.rejects(
    f.bridge(undefined, { GJ_CAPTURE_DIR: f.path('absent') + '/../new' }),
    /ENOENT/,
  );
  assert.equal(existsSync(f.path('absent')), false);
  assert.equal(existsSync(f.path('new')), false);
});

test('GJR-08 review F8 a silent fixture startup has a deadline and reports stderr', async (t) => {
  const f = fixture(t);
  f.write(
    'silent.cjs',
    `console.error('waiting for startup');
    console.log = () => {};
    setTimeout(() => process.exit(1), 1500);`,
  );
  await assert.rejects(
    f.bridge(
      undefined,
      { NODE_OPTIONS: `--require "${f.path('silent.cjs')}"` },
      undefined,
      700,
    ),
    /bridge readiness timed out: waiting for startup/,
  );
});

test('GJR-08 F10 concurrent recovery elects only one capture root owner', async (t) => {
  const f = fixture(t);
  const first = await f.bridge();
  await first.stop('SIGKILL');
  const contenders = [rootContender(t, f), rootContender(t, f)];
  await until(() => contenders.every((c) => c.messages.includes('entered')));
  for (const c of contenders) c.child.send('acquire');
  await until(() => contenders.some((c) => c.messages.includes('owned')));
  const winner = contenders.find((c) => c.messages.includes('owned'));
  const loser = contenders.find((c) => c !== winner);
  assert.deepEqual(await loser.closed, [1, null]);
  assert.match(
    loser.error(),
    /capture root is already owned by a running bridge/,
  );
  assert.equal(winner.child.exitCode, null);
  winner.child.send('release');
  assert.deepEqual(await winner.closed, [0, null]);
  const third = rootContender(t, f);
  await until(() => third.messages.includes('entered'));
  third.child.send('acquire');
  await until(() => third.messages.includes('owned'));
  third.child.send('release');
  assert.deepEqual(await third.closed, [0, null]);
});

test('GJR-08 F5 a restored PID lock cannot impersonate an unrelated process', async (t) => {
  const f = fixture(t);
  symlinkSync(String(process.pid), f.path('captures.ghostjack-lock'));
  const { api } = await f.bridge();
  assert.equal((await api('hello')).status, 200);
});

test(
  'GJR-08 F5 kernel exit releases ownership before the owner is reaped',
  {
    skip: process.platform !== 'linux',
  },
  async (t) => {
    const f = fixture(t);
    // Python deliberately leaves the Node owner as a zombie until told to reap.
    const supervisor = spawn(
      'python3',
      [
        '-c',
        `
import os, sys
pid = os.fork()
if pid == 0:
    os.execve(sys.argv[1], [sys.argv[1], '--input-type=module', '-e', "import {ownCaptureRoot} from './src/capture-paths.mjs'; await ownCaptureRoot(); console.log('owned'); setInterval(() => {}, 1000);"], os.environ)
print(pid, flush=True)
sys.stdin.readline()
os.waitpid(pid, 0)
`,
        process.execPath,
      ],
      {
        cwd: f.path('.'),
        env: { ...process.env, ...f.env },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    let output = '';
    supervisor.stdout.on('data', (data) => (output += data));
    const closed = once(supervisor, 'close');
    t.after(async () => {
      supervisor.stdin.end('reap\n');
      await closed;
    });
    await until(() => output.includes('owned'));
    const pid = Number(output.split('\n')[0]);
    t.after(() => {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* exited */
      }
    });
    process.kill(pid, 'SIGKILL');
    await until(
      () => readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1][0] === 'Z',
    );
    const { api } = await f.bridge();
    assert.equal((await api('hello')).status, 200);
  },
);

test('GJR-08 F6 a writable volume under a read-only parent supports startup', async (t) => {
  const f = fixture(t);
  mkdirSync(f.path('mount/volume'), { recursive: true });
  chmodSync(f.path('mount'), 0o555);
  try {
    const { api } = await f.bridge(undefined, {
      GJ_CAPTURE_DIR: f.path('mount/volume'),
    });
    assert.equal((await api('hello')).status, 200);
    await finishRecording(api);
  } finally {
    chmodSync(f.path('mount'), 0o755);
  }
});

test('GJR-08 F6 replacing a directory cannot discard its live path ownership', async (t) => {
  const f = fixture(t);
  const { startDuplicate } = await f.bridge();
  renameSync(f.path('captures'), f.path('previous-captures'));
  mkdirSync(f.path('captures'));
  const probe = createServer().listen(0);
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const duplicate = startDuplicate({ PORT: String(port) });
  assert.equal(duplicate.status, 1);
  assert.match(duplicate.stderr, /capture root is already owned/);
});

test('GJR-08 F7 acquisition never binds the former TCP guard port', async (t) => {
  const f = fixture(t);
  const lock = `${realpathSync(f.path('captures'))}.ghostjack-lock`;
  const port =
    49152 + (createHash('sha256').update(lock).digest().readUInt16BE() % 16384);
  // Model the occupied former guard without competing with other workers.
  f.write(
    'occupied-guard.cjs',
    `
const net = require('node:net');
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function(port, ...args) {
  if (port === ${port}) {
    process.nextTick(() => this.emit('error', Object.assign(new Error('occupied former guard'), {code: 'EADDRINUSE'})));
    return this;
  }
  return listen.call(this, port, ...args);
};
require('node:module').syncBuiltinESMExports();`,
  );
  const { api } = await f.bridge(undefined, {
    NODE_OPTIONS: `--require "${f.path('occupied-guard.cjs')}"`,
  });
  assert.equal((await api('hello')).status, 200);
});

test('GJR-08 F8 importing the shipped fake camera does not generate fixtures', async (t) => {
  const f = fixture(t);
  mkdirSync(f.path('tools'));
  copyFileSync(
    new URL('tools/fake-camera.mjs', root),
    f.path('tools/fake-camera.mjs'),
  );
  const result = childProcess.spawnSync(
    process.execPath,
    ['--input-type=module', '-e', "await import('./tools/fake-camera.mjs')"],
    {
      cwd: f.path('.'),
      env: { ...process.env, ...f.env },
      encoding: 'utf8',
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readdirSync(f.path('captures')), []);
});

test('GJR-08 F8 a refused fake bridge preserves every owner fixture', async (t) => {
  const f = fixture(t);
  mkdirSync(f.path('tools'));
  copyFileSync(
    new URL('tools/fake-camera.mjs', root),
    f.path('tools/fake-camera.mjs'),
  );
  const { startDuplicate } = await f.bridge(undefined, {
    GJ_FAKE_CAMERA: f.path('tools/fake-camera.mjs'),
  });
  const names = [
    'fake-still.jpg',
    'fake-other.jpg',
    'fake-small.jpg',
    'fake-small2.jpg',
    'fake-stream.mp4',
  ];
  for (const name of names) {
    assert.ok(statSync(f.path('captures/' + name)).size > 0);
    f.write('captures/' + name, 'owner fixture');
  }
  const probe = createServer().listen(0);
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const duplicate = startDuplicate({ PORT: String(port) });
  assert.equal(duplicate.status, 1);
  assert.match(duplicate.stderr, /capture root is already owned/);
  for (const name of names)
    assert.equal(
      readFileSync(f.path('captures/' + name), 'utf8'),
      'owner fixture',
    );
});

test('72fffaa F8 a saved session connects after a startup hello on its first navigation', async (t) => {
  const f = fixture(t);
  cpSync(new URL('web/', root), f.path('web'), { recursive: true });
  const file = f.path('src/capture-paths.mjs');
  writeFileSync(
    file,
    readFileSync(file, 'utf8').replace(
      'export async function ownCaptureRoot() {',
      `export async function ownCaptureRoot() {
    const { existsSync } = await import('node:fs');
    while (existsSync(new URL('../startup-gate', import.meta.url)))
      await new Promise(resolve => setTimeout(resolve, 10));
  `,
    ),
  );
  f.write('startup-gate', '');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.addInitScript(() => {
    localStorage.setItem('token', 'offline-test');
  });
  const hellos = [];
  page.on('response', (response) => {
    if (new URL(response.url()).pathname === '/api/hello')
      hellos.push(response.status());
  });
  let navigations = 0;
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) navigations++;
  });
  const bridge = await f.bridge(undefined, {}, async ({ url }) => {
    await until(async () => {
      try {
        await fetch(url);
        return true;
      } catch {
        return false;
      }
    });
    const response = await page.goto(url);
    assert.equal(response.status(), 200);
    await page.locator('#live').waitFor({ state: 'attached' });
    assert.equal(await page.locator('#live').isDisabled(), true);
    await until(() => hellos.includes(503));
    rmSync(f.path('startup-gate'));
  });
  assert.equal((await bridge.api('hello')).status, 200);
  await until(() => hellos.includes(200));
  await until(() => page.locator('#live').isEnabled());
  assert.equal(hellos.at(-1), 200);
  assert.equal(await page.locator('#demo').isHidden(), true);
  assert.equal(navigations, 1);
  assert.equal(await page.locator('#live').count(), 1);
});

for (const scenario of ['unrelated 503', 'deadline', 'jack out']) {
  test(`72fffaa F8 saved hello retry stops on ${scenario}`, async (t) => {
    const f = fixture(t);
    cpSync(new URL('web/', root), f.path('web'), { recursive: true });
    f.write(
      'web/app.js',
      read('web/app.js').replace(
        'SAVED_STARTUP_MS = 15_000',
        'SAVED_STARTUP_MS = 1250',
      ),
    );
    const { url } = await f.bridge();
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.addInitScript(() => {
      localStorage.setItem('token', 'offline-test');
    });
    let hellos = 0;
    await page.route('**/api/hello', (route) => {
      hellos++;
      return route.fulfill({
        status: 503,
        json: {
          error:
            scenario === 'unrelated 503'
              ? 'under maintenance'
              : 'capture root is starting',
        },
      });
    });
    await page.goto(url);
    await until(() => hellos > 0);
    if (scenario === 'jack out')
      await page.locator('#jackOut').evaluate((button) => button.click());
    await until(() => page.locator('#demo').isVisible());
    const stopped = hellos;
    if (scenario === 'deadline') {
      assert.ok(stopped >= 2);
      assert.match(
        await page.locator('#status').textContent(),
        /still starting/,
      );
    } else assert.equal(stopped, 1);
    await sleep(650);
    assert.equal(hellos, stopped);
    assert.equal(await page.locator('#live').isDisabled(), true);
  });
}

test('GJR-08 F11 git ignores a running bridge ownership lock', async (t) => {
  const f = fixture(t);
  copyFileSync(new URL('.gitignore', root), f.path('.gitignore'));
  execFileSync('git', ['init', '-q'], { cwd: f.path('.') });
  await f.bridge(undefined, { GJ_CAPTURE_DIR: f.path('volume') });
  const locks = [f.path('volume/.ghostjack-lock')].filter(existsSync);
  assert.ok(locks.length > 0);
  for (const lock of locks) {
    const ignored = childProcess.spawnSync('git', ['check-ignore', lock], {
      cwd: f.path('.'),
      encoding: 'utf8',
    });
    assert.equal(ignored.status, 0, ignored.stdout + ignored.stderr);
  }
});

test('GJR-08 F12 NOTICE credits capture-root implementation and regression tests', () => {
  assert.ok(
    read('NOTICE.md')
      .replace(/\s+/g, ' ')
      .includes(
        'OpenAI Codex contributed the GJR-08 capture-root implementation and regression tests.',
      ),
  );
});

test('GJR-02 a deleted recording returns 404 and the bridge serves the next request', async (t) => {
  const f = fixture(t);
  const { api } = await f.bridge();
  const id = await finishRecording(api);
  rmSync(f.path(`captures/rec-${id}.mp4`));

  const missing = await api(`record/${id}`);
  assert.equal(missing.status, 404);
  assert.ok((await missing.json()).error);
  const next = await api('record');
  assert.equal(next.status, 200);
  assert.equal((await next.json()).recording, null);
});

test('Q1544 a capture stamp covers acquisition, coordinate revisions and bridge restarts', async (t) => {
  const f = fixture(t);
  const first = await f.bridge();
  const check = 'snapshot-pose?pan=0&tilt=0';
  const header = 'X-GJ-Snapshot-Pose';
  const stamp = (await first.api('snapshot.jpg')).headers.get(header);
  assert.ok(stamp);
  assert.equal(await (await first.api(check)).json(), stamp);
  assert.equal(
    await (await first.api('snapshot-pose?pan=10&tilt=0')).json(),
    null,
  );
  rmSync(f.path('full-snapshot-request'));
  f.write('snapshot-gate', '');
  const pending = first.api('snapshot.jpg');
  await until(() => existsSync(f.path('full-snapshot-request')));
  // The coordinates return to center before the camera finishes the read.
  for (const pan of [10, 0])
    assert.equal((await first.api('aim', { pan, tilt: 0 })).status, 200);
  rmSync(f.path('snapshot-gate'));
  const frame = await pending;
  assert.equal(frame.status, 200);
  assert.equal(frame.headers.get(header), null);
  const next = (await first.api('snapshot.jpg')).headers.get(header);
  assert.ok(next && next !== stamp);
  assert.equal(await (await first.api(check)).json(), next);
  await first.stop();
  const restarted = await f.bridge();
  const fresh = await (await restarted.api(check)).json();
  assert.ok(fresh && fresh !== next);
});

test('Q1564 no stamp while the camera has moved but not acknowledged it', async (t) => {
  const f = fixture(t);
  const { api } = await f.bridge();
  const header = 'X-GJ-Snapshot-Pose';
  const lookup = async (pan) =>
    (await api(`snapshot-pose?pan=${pan}&tilt=0`)).json();
  assert.equal((await api('aim', { pan: 0, tilt: 0 })).status, 200);
  const center = (await api('snapshot.jpg')).headers.get(header);
  assert.ok(center);
  assert.equal(await lookup(0), center);
  f.write('move-gate', '');
  try {
    const step = api('move', { dx: 10 });
    await until(() => existsSync(f.path('move-request')));
    // The camera has taken the step but still owes its acknowledgment.
    f.write('still.jpg', 'synthetic +10 view');
    const aim = await (await api('aim')).json();
    assert.deepEqual([aim.motion, aim.issued, aim.pan], [1, 0, 0]);
    const during = await api('snapshot.jpg');
    assert.equal(during.status, 200);
    assert.equal(await during.text(), 'synthetic +10 view');
    assert.equal(during.headers.get(header), null);
    assert.equal(await lookup(0), null);
    assert.equal(await lookup(10), null);
    rmSync(f.path('move-gate'));
    assert.equal((await step).status, 200);
  } finally {
    rmSync(f.path('move-gate'), { force: true });
  }
  // Untracked, the step leaves the position unknown until it is published.
  assert.equal((await api('aim', { pan: 10, tilt: 0 })).status, 200);
  // Still inside the step's movement time and dispatch cooldown.
  assert.equal((await api('snapshot.jpg')).headers.get(header), null);
  await sleep(1100);
  const settled = (await api('snapshot.jpg')).headers.get(header);
  assert.ok(settled && settled !== center);
  assert.equal(await lookup(10), settled);
  assert.equal(await lookup(0), null);
});

test('Q1566 the largest saved revision still gives each write a new stamp', async (t) => {
  const f = fixture(t);
  f.write(
    '.config/ghostjack/aim.json',
    JSON.stringify({ pan: 0, tilt: 0, revision: Number.MAX_SAFE_INTEGER }),
  );
  const { api } = await f.bridge();
  const header = 'X-GJ-Snapshot-Pose';
  const lookup = async () => (await api('snapshot-pose?pan=0&tilt=0')).json();
  const publish = async (pan) => {
    const r = await api('aim', { pan, tilt: 0 });
    assert.equal(r.status, 200);
    const { boot, revision } = await r.json();
    assert.ok(Number.isSafeInteger(revision));
    return `${boot}/${revision}`;
  };
  const writes = [await publish(0)];
  const first = (await api('snapshot.jpg')).headers.get(header);
  assert.ok(first);
  assert.equal(await lookup(), first);
  writes.push(await publish(10), await publish(0));
  assert.equal(new Set(writes).size, 3);
  // Out and back across the limit: the first frame no longer matches.
  const centerNow = await lookup();
  assert.ok(centerNow && centerNow !== first);
  assert.equal((await api('snapshot.jpg')).headers.get(header), centerNow);
  const saved = JSON.parse(
    readFileSync(f.path('.config/ghostjack/aim.json'), 'utf8'),
  );
  assert.deepEqual([saved.pan, saved.revision], [0, 3]);
});

test('Q1566 an exhausted movement counter refuses the move before the camera', async (t) => {
  const f = fixture(t);
  f.write(
    '.config/ghostjack/aim.json',
    JSON.stringify({ pan: 0, tilt: 0, motion: Number.MAX_SAFE_INTEGER }),
  );
  const { api } = await f.bridge();
  const before = (await api('snapshot.jpg')).headers.get('X-GJ-Snapshot-Pose');
  assert.ok(before);
  const r = await api('move', { dx: 10 });
  assert.equal(r.status, 503);
  assert.match((await r.json()).error, /counters are exhausted/);
  assert.equal(existsSync(f.path('move-request')), false);
  assert.equal(
    (await (await api('aim')).json()).motion,
    Number.MAX_SAFE_INTEGER,
  );
});

test('Q935 goto owns movement through delayed dispatch and its cooldown', async (t) => {
  const f = fixture(t);
  f.write('move-delay', '1600');
  const { api } = await f.bridge();
  const trip = api('goto', { pan: 10, tilt: 0 });
  await until(() => existsSync(f.path('move-request')));
  await sleep(1250);
  const during = await api('move', { dx: 10 });
  await until(() => existsSync(f.path('move-ack')));
  const after = await api('travel', { dx: 10 });
  assert.equal((await trip).status, 200);
  assert.deepEqual([during.status, after.status], [429, 429]);
  assert.equal(statSync(f.path('move-request')).size, 1);
});

test('Q935 a stale arrival cannot shorten another trip', async (t) => {
  const { bridge } = fixture(t);
  const { api } = await bridge();
  const travel = async () => (await api('travel', { dx: 80 })).json();
  const first = await travel();
  await api('travel/done', { travelId: first.travelId });
  await sleep(1100);
  const second = await travel();
  await api('travel/done', { travelId: first.travelId });
  await sleep(1100);
  assert.equal((await api('move', { dx: 10 })).status, 429);
  assert.ok(second.travelId && second.travelId !== first.travelId);
});

for (const failure of ['first', 'second', 'always']) {
  test(`Q1496/Q1513 goto returns a snapshot when the thumbnail fails (${failure})`, async (t) => {
    const f = fixture(t);
    f.write('fail-thumb', failure);
    f.write('thumb-results', '');
    const { api } = await f.bridge();
    const pan = failure === 'always' ? 10 : 60;
    const response = await api('goto', { pan, tilt: 0 });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/jpeg');
    assert.ok((await response.arrayBuffer()).byteLength);
    assert.equal(response.headers.get('x-gj-pan'), String(pan));
    assert.equal(
      response.headers.get('x-gj-settled'),
      failure === 'always' ? '0' : '1',
    );
    const previews = readFileSync(f.path('thumb-results'), 'utf8');
    assert.equal(count(f, 'full-snapshot-request'), 1);
    assert.equal(count(f, 'move-request'), 1);
    if (failure === 'always') {
      // A 10-unit trip has a 1200 ms settling budget (500 + 10 * 70).
      // Observe the camera request itself, before final image conversion.
      const elapsed =
        statSync(f.path('full-snapshot-request')).mtimeMs -
        statSync(f.path('move-ack')).mtimeMs;
      assert.ok(
        elapsed >= 1100 && elapsed <= 1800,
        `main frame at ${elapsed} ms`,
      );
      assert.match(previews, /^F{2,}$/);
    } else {
      assert.equal(previews, failure === 'first' ? 'FMM' : 'MFMM');
      assert.equal(count(f, 'snapshot-request'), previews.length);
    }
  });
}

test('Q1510/Q1522 repeating an unconfirmed goto stays unsettled until two pictures match', async (t) => {
  const f = fixture(t);
  f.write('fail-thumb', 'always');
  let bridge = await f.bridge();
  const goto = async () => {
    const response = await bridge.api('goto', { pan: 10, tilt: 0, width: 320 });
    assert.equal(response.status, 200);
    assert.ok((await response.arrayBuffer()).byteLength);
    assert.equal(response.headers.get('x-gj-pan'), '10');
    return response.headers.get('x-gj-settled');
  };
  assert.equal(await goto(), '0');
  const previews = statSync(f.path('snapshot-request')).size;
  await bridge.stop();
  bridge = await f.bridge();
  // Same target, nothing to move: the earlier timeout must still stand.
  assert.equal(await goto(), '0');
  assert.ok(statSync(f.path('snapshot-request')).size > previews);
  assert.equal(statSync(f.path('move-request')).size, 1);
  // Fresh matching pictures for this pose confirm it, still without a move.
  rmSync(f.path('fail-thumb'));
  const beforeMatch = count(f, 'snapshot-request');
  assert.equal(await goto(), '1');
  const confirmed = count(f, 'snapshot-request');
  assert.ok(confirmed >= beforeMatch + 2);
  await bridge.stop();
  bridge = await f.bridge();
  assert.equal(await goto(), '1');
  assert.equal(count(f, 'snapshot-request'), confirmed);
  assert.equal(statSync(f.path('move-request')).size, 1);
});

test('Q1526 a later trip retires an unconfirmed goto, so a no-move goto elsewhere is settled', async (t) => {
  const f = fixture(t);
  // Previews never match, as when someone is moving in the room.
  f.write('fail-thumb', 'always');
  const { api } = await f.bridge();
  const first = await api('goto', { pan: 10, tilt: 0, width: 320 });
  assert.equal(first.headers.get('x-gj-settled'), '0');
  await first.arrayBuffer();
  const trip = await (await api('travel', { dx: 20 })).json();
  assert.equal(trip.ok, true);
  await api('travel/done', { travelId: trip.travelId });
  await sleep(1100);
  // The page records its estimate of where the trip ended.
  assert.equal((await api('aim', { pan: 30, tilt: 0 })).status, 200);
  const previews = count(f, 'snapshot-request');
  const started = performance.now();
  const response = await api('goto', { pan: 30, tilt: 0, width: 320 });
  const ms = performance.now() - started;
  assert.equal(response.status, 200);
  await response.arrayBuffer();
  assert.equal(response.headers.get('x-gj-pan'), '30');
  // Nothing moved since the observed arrival: no confirmation wait.
  assert.equal(response.headers.get('x-gj-settled'), '1');
  assert.equal(count(f, 'snapshot-request'), previews);
  assert.equal(count(f, 'move-request'), 2);
  assert.ok(ms < 1500, `goto took ${Math.round(ms)} ms`);
});

test('Q1526 a stale bare unconfirmed flag from aim.json waits only at the current pose', async (t) => {
  const f = fixture(t);
  f.write('fail-thumb', 'always');
  f.write(
    '.config/ghostjack/aim.json',
    JSON.stringify({
      updated: 1,
      revision: 3,
      issued: 0,
      openMoves: [],
      unmeasured: [],
      journal: [],
      resets: [],
      pan: 10,
      tilt: 0,
      unconfirmedArrival: true,
    }),
  );
  const { api } = await f.bridge();
  assert.equal((await (await api('aim')).json()).unconfirmedArrival, undefined);
  const at = await api('goto', { pan: 10, tilt: 0, width: 320 });
  await at.arrayBuffer();
  assert.equal(at.headers.get('x-gj-settled'), '0');
  assert.ok(count(f, 'snapshot-request') >= 2);
  assert.equal(count(f, 'move-request'), 0);
});

// A goto with failing thumbnails: status and headers, body consumed.
async function gotoAt(api, pan, tilt = 0) {
  const response = await api('goto', { pan, tilt, width: 320 });
  const body =
    response.headers.get('content-type') === 'image/jpeg'
      ? await response.arrayBuffer()
      : await response.json();
  return {
    status: response.status,
    settled: response.headers.get('x-gj-settled'),
    pan: response.headers.get('x-gj-pan'),
    body,
  };
}
const savedAim = (f) =>
  JSON.parse(readFileSync(f.path('.config/ghostjack/aim.json'), 'utf8'));
const aimNow = async (api) => (await api('aim')).json();
// The pending target's place; its `motion` stamp is checked where it matters.
const savedArrival = (f) => {
  const marker = savedAim(f).unconfirmedArrival;
  return marker && { pan: marker.pan, tilt: marker.tilt };
};
// The fake camera's next move() fails once when `move-fail` says how:
// `before` the motor command is sent (camera sign-in fails), or `after` it
// went out and its acknowledgment was lost.
function failingMoves(f) {
  const source = readFileSync(f.path('camera.mjs'), 'utf8');
  const patched = source
    .replace(
      "import { appendFileSync, existsSync, readFileSync } from 'node:fs';",
      "import { appendFileSync, existsSync, readFileSync, rmSync } from 'node:fs';",
    )
    .replace(
      "export async function move() {\n  mark('move-request');",
      `export async function move() {
  const failure = existsSync(file('move-fail'))
    ? readFileSync(file('move-fail'), 'utf8')
    : '';
  if (failure) rmSync(file('move-fail'));
  if (failure === 'before')
    throw Object.assign(new Error('camera sign-in failed'), { moveSent: false });
  mark('move-request');
  if (failure === 'after') throw new Error('acknowledgment lost');`,
    );
  assert.match(patched, /rmSync\(file\('move-fail'\)\)/);
  assert.match(patched, /readFileSync, rmSync/);
  f.write('camera.mjs', patched);
}

// Keep the real adapter's enqueue/withSession/run/call/move chain. Only the
// Keychain and Chromium transport are synthetic; a second motor send would
// succeed, exposing a blind retry as a false successful bridge response.
function realMotorMoves(f, failure) {
  copyFileSync(f.path('camera.mjs'), f.path('fake-camera.mjs'));
  f.write(
    'camera.mjs',
    `import childProcess from 'node:child_process';
import { appendFileSync, existsSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { chromium } from ${JSON.stringify(import.meta.resolve('playwright-core'))};
export { snapshot, streamUrl, talkUrl } from './fake-camera.mjs';
const mark = (name) => appendFileSync(new URL(name, import.meta.url), '1');
const flag = (name) => existsSync(new URL(name, import.meta.url));
childProcess.execFile = (_cmd, args, _options, done) =>
  done(null, args.includes('-w') ? 'fixture' : '"acct"<blob>="fixture"');
syncBuiltinESMExports();
let motorCommands = 0;
let launches = 0;
const page = {
  goto() {}, waitForTimeout() {}, isEnabled() {}, click() {}, fill() {},
  waitForFunction() {},
  evaluate(_fn, args) {
    if (flag('close-all-pages') || (this.first && flag('close-first-page')))
      throw new Error('Target page, context or browser has been closed');
    if (!Array.isArray(args)) return;
    if (args[1] === 'ccm_video_srcs_get') return { vss: [{ extension: { conf: {} } }] };
    if (args[1] !== 'ccm_ptz_ctl') return {};
    mark('move-request');
    if (++motorCommands === 1 && ${JSON.stringify(failure)}) {
      if (${JSON.stringify(failure)} === 'throw')
        throw new Error('page lost after send');
      return { ret: { code: ${JSON.stringify(failure)} } };
    }
    return {};
  },
};
chromium.launch = async () => {
  mark('sign-ins');
  const tab = { ...page, first: ++launches === 1 };
  return { newPage: () => tab, close() { mark('closed-sessions'); } };
};
import * as adapter from ${JSON.stringify(new URL('src/camera.mjs', root).href)};
export const { status, shutdown } = adapter;
export async function move(...args) {
  try { return await adapter.move(...args); }
  catch (error) { mark('move-sent-' + error.moveSent); throw error; }
}
`,
  );
}

for (const reset of ['re-center', 'Find limits']) {
  for (const restart of [false, true]) {
    test(`Q1545 ${reset} clears an orphaned tracked ticket${restart ? ' after restart' : ''} and permits goto`, async (t) => {
      const f = fixture(t);
      let bridge = await f.bridge();
      const response = await bridge.api('move', { dx: 10, trackAim: true });
      assert.equal(response.status, 200);
      const { ticket } = await response.json();
      assert.equal(ticket, 1);
      // Nobody settles this receipt, as when its reply never reaches a page.
      if (restart) {
        await bridge.stop();
        bridge = await f.bridge();
      }
      const shared = await aimNow(bridge.api);
      assert.deepEqual(shared.openMoves, [ticket]);
      const refused = await gotoAt(bridge.api, 1);
      assert.equal(refused.status, 409);
      const centered = await bridge.api('aim', {
        pan: 0,
        tilt: 0,
        settle: {
          boot: shared.boot,
          revision: shared.revision,
          tickets: [],
          reset: 'new-center',
          ...(reset === 'Find limits' && {
            measuredThrough: shared.issued,
            untracked: shared.untracked,
          }),
        },
      });
      assert.equal(centered.status, 200);
      assert.deepEqual((await centered.json()).openMoves, []);
      await bridge.stop();
      bridge = await f.bridge();
      await sleep(1100);
      assert.deepEqual((await aimNow(bridge.api)).openMoves, []);
      assert.equal((await gotoAt(bridge.api, 1)).status, 200);
      assert.equal(count(f, 'move-request'), 2);
    });
  }
}

test('Q1545 a measured reset supersedes tracked and unmeasured tickets but keeps later tickets', async (t) => {
  const f = fixture(t);
  const { api } = await f.bridge();
  for (const unmeasured of [false, true, false]) {
    assert.equal(
      (await api('move', { dx: 10, trackAim: true, unmeasured })).status,
      200,
    );
    await sleep(1100);
  }
  const shared = await aimNow(api);
  const centered = await api('aim', {
    pan: 0,
    tilt: 0,
    settle: {
      boot: shared.boot,
      revision: shared.revision,
      tickets: [],
      reset: 'measured-center',
      measuredThrough: 2,
      untracked: shared.untracked,
    },
  });
  assert.equal(centered.status, 200);
  const remaining = await centered.json();
  assert.deepEqual([remaining.openMoves, remaining.unmeasured], [[3], []]);
  assert.equal((await gotoAt(api, 1)).status, 409);
  assert.equal(
    (
      await api('aim', {
        pan: 10,
        tilt: 0,
        settle: {
          boot: remaining.boot,
          revision: remaining.revision,
          tickets: [3],
        },
      })
    ).status,
    200,
  );
  assert.equal((await gotoAt(api, 11)).status, 200);
});

test('Q1545 an orphan expires into poseUnknown after 60 seconds of uptime and re-center permits goto', async (t) => {
  const f = fixture(t);
  const bridge = await f.bridge();
  assert.equal(
    (await bridge.api('move', { dx: 10, trackAim: true })).status,
    200,
  );
  const issued = await aimNow(bridge.api);
  assert.deepEqual(issued.openMoves, [1]);
  await sleep(58_000);
  assert.deepEqual((await aimNow(bridge.api)).openMoves, [1]);
  await until(() => savedAim(f).poseUnknown === true);
  const expired = await aimNow(bridge.api);
  assert.deepEqual([expired.openMoves, expired.poseUnknown], [[], true]);
  assert.deepEqual(savedAim(f).moveTimers, {});
  assert.ok(expired.revision > issued.revision);
  assert.equal((await gotoAt(bridge.api, 1)).status, 409);
  const centered = await bridge.api('aim', {
    pan: 0,
    tilt: 0,
    settle: {
      boot: expired.boot,
      revision: expired.revision,
      tickets: [],
      reset: 'expired-center',
    },
  });
  assert.equal(centered.status, 200);
  assert.equal((await centered.json()).poseUnknown, undefined);
  assert.equal((await gotoAt(bridge.api, 1)).status, 200);
});

test('Q1545 a legacy ticket gets one persisted grace period across restarts', async (t) => {
  const f = fixture(t);
  f.write(
    '.config/ghostjack/aim.json',
    JSON.stringify({ pan: 0, tilt: 0, issued: 1, openMoves: [1] }),
  );
  let bridge = await f.bridge();
  assert.deepEqual(savedAim(f).moveTimers[1], { graceGiven: true });
  await sleep(200);
  await bridge.stop();
  const left = savedAim(f).moveTimers[1].remainingMs;
  assert.ok(left > 0 && left <= 59_800);
  bridge = await f.bridge();
  assert.deepEqual(savedAim(f).moveTimers[1], { graceGiven: true });
  const shared = await aimNow(bridge.api);
  assert.deepEqual(shared.openMoves, [1]);
  assert.equal(shared.poseUnknown, undefined);
  await bridge.stop();
  assert.ok(savedAim(f).moveTimers[1].remainingMs < left);
});

test('Q1545 expiration retires only old tickets and requires a reset covering the unknown pose', async (t) => {
  const f = fixture(t);
  f.write(
    '.config/ghostjack/aim.json',
    JSON.stringify({
      pan: 0,
      tilt: 0,
      issued: 3,
      openMoves: [1, 2, 3],
      unmeasured: [1, 2, 3],
      moveTimers: {
        1: { graceGiven: true, remainingMs: 0 },
        2: { graceGiven: true, remainingMs: 59_000 },
        3: { graceGiven: true, remainingMs: 0 },
      },
    }),
  );
  const { api } = await f.bridge();
  await until(() => savedAim(f).poseUnknown === true);
  const shared = await aimNow(api);
  assert.deepEqual([shared.openMoves, shared.unmeasured], [[2], [2]]);
  assert.deepEqual(Object.keys(savedAim(f).moveTimers), ['2']);
  const settled = await api('aim', {
    pan: 10,
    tilt: 0,
    settle: { boot: shared.boot, revision: shared.revision, tickets: [2] },
  });
  assert.equal(settled.status, 200);
  const remaining = await settled.json();
  assert.deepEqual([remaining.openMoves, remaining.poseUnknown], [[], true]);
  assert.equal((await gotoAt(api, 11)).status, 409);
  // The later ticket already expired, but an older measurement still cannot
  // account for it by rebasing its revision. A current re-center can.
  const oldReset = await api('aim', {
    pan: 0,
    tilt: 0,
    settle: {
      boot: remaining.boot,
      revision: remaining.revision,
      tickets: [],
      reset: 'older-measurement',
      measuredThrough: 1,
    },
  });
  assert.equal(oldReset.status, 200);
  const stale = await oldReset.json();
  assert.equal(stale.poseUnknown, true);
  assert.equal((await gotoAt(api, 1)).status, 409);
  assert.equal(
    (
      await api('aim', {
        pan: 0,
        tilt: 0,
        settle: {
          boot: remaining.boot,
          revision: stale.revision,
          tickets: [],
          reset: 'old-center',
        },
      })
    ).status,
    200,
  );
  assert.equal((await gotoAt(api, 1)).status, 200);
});

test('Q1545 reset ticket boundaries are validated and zero never supersedes a later ticket', async (t) => {
  const f = fixture(t);
  const { api } = await f.bridge();
  assert.equal((await api('move', { dx: 10, trackAim: true })).status, 200);
  const shared = await aimNow(api);
  const body = {
    pan: 0,
    tilt: 0,
    settle: {
      boot: shared.boot,
      revision: shared.revision,
      tickets: [],
      reset: 'bounded-center',
    },
  };
  for (const measuredThrough of [-1, 1.5, '1', null, 2]) {
    assert.equal(
      (
        await api('aim', {
          ...body,
          settle: { ...body.settle, measuredThrough },
        })
      ).status,
      measuredThrough === 2 ? 409 : 400,
    );
    assert.deepEqual(await aimNow(api), shared);
  }
  const reset = await api('aim', {
    ...body,
    settle: { ...body.settle, measuredThrough: 0 },
  });
  assert.equal(reset.status, 200);
  assert.deepEqual((await reset.json()).openMoves, [1]);
  assert.equal((await gotoAt(api, 1)).status, 409);
});

for (const failure of ['timeout', 'empty', 'throw']) {
  test(`Q1546 real camera.move never retries a sent motor command after ${failure}`, async (t) => {
    const f = fixture(t);
    realMotorMoves(f, failure);
    let bridge = await f.bridge();
    const response = await bridge.api('travel', { dx: 80, trackAim: true });
    assert.equal(response.status, 502);
    assert.match((await response.json()).error, /ccm_ptz_ctl failed|page lost/);
    assert.equal(count(f, 'move-request'), 1);
    assert.equal(count(f, 'sign-ins'), 1);
    assert.equal(count(f, 'closed-sessions'), 1);
    assert.equal(savedAim(f).poseUnknown, true);
    assert.equal((await bridge.api('move', { dx: 10 })).status, 429);
    await bridge.stop();
    bridge = await f.bridge();
    assert.equal((await aimNow(bridge.api)).poseUnknown, true);
    assert.equal((await gotoAt(bridge.api, 1)).status, 409);
    assert.equal(count(f, 'move-request'), 1);
  });
}

test('Q1546 real camera.move tags pre-send failures and read-only calls still retry safely', async (t) => {
  let signIns = 0;
  let motorCommands = 0;
  let reads = 0;
  const page = {
    goto() {},
    waitForTimeout() {},
    isEnabled() {},
    click() {},
    fill() {},
    waitForFunction() {},
    evaluate(_fn, args) {
      if (!Array.isArray(args)) return;
      if (args[1] === 'ccm_ptz_ctl') motorCommands++;
      if (args[1] === 'ccm_info_get' && ++reads === 1)
        return { ret: { code: 'timeout' } };
      return {};
    },
  };
  const keychain = t.mock.method(
    childProcess,
    'execFile',
    (_cmd, args, _options, done) =>
      done(null, args.includes('-w') ? 'fixture' : '"acct"<blob>="fixture"'),
  );
  syncBuiltinESMExports();
  t.mock.method(chromium, 'launch', async () => {
    if (++signIns === 1) throw new Error('sign-in unavailable');
    return { newPage: () => page, close() {} };
  });
  const camera = await import(new URL('src/camera.mjs', root));
  try {
    await assert.rejects(camera.move(10, 0), (e) => e.moveSent === false);
    assert.equal(motorCommands, 0);
    // An explicit later move can acquire a session after the failed sign-in.
    await camera.move(10, 0);
    assert.equal(motorCommands, 1);
    await camera.raw('ccm_info_get');
    assert.equal(reads, 2);
    assert.equal(signIns, 3);
    assert.equal(motorCommands, 1);
  } finally {
    await camera.shutdown();
    keychain.mock.restore();
    syncBuiltinESMExports();
  }
});

test('GJR-03 real camera.talkUrl never resends a talk request after a lost reply', async (t) => {
  let signIns = 0;
  let talkRequests = 0;
  const page = {
    goto() {},
    waitForTimeout() {},
    isEnabled() {},
    click() {},
    fill() {},
    waitForFunction() {},
    evaluate(_fn, args) {
      if (!Array.isArray(args) || args[1] !== 'ccm_talk') return {};
      // The first reply is lost to the transport's timeout; a resend would
      // receive this fixture address and leave the first one unpublished.
      if (++talkRequests === 1) return { ret: { code: 'timeout' } };
      return { uri: { url: 'rtmp://fixture.invalid/talk' } };
    },
  };
  const keychain = t.mock.method(
    childProcess,
    'execFile',
    (_cmd, args, _options, done) =>
      done(null, args.includes('-w') ? 'fixture' : '"acct"<blob>="fixture"'),
  );
  syncBuiltinESMExports();
  t.mock.method(chromium, 'launch', async () => {
    signIns++;
    return { newPage: () => page, close() {} };
  });
  const camera = await import(new URL('src/camera.mjs', root));
  try {
    await assert.rejects(
      camera.talkUrl(),
      (e) => e.talkSent === true && /ccm_talk failed: timeout/.test(e.message),
    );
    assert.equal(talkRequests, 1);
    assert.equal(signIns, 1);
    // A later speech job asks for its own address once.
    assert.equal(await camera.talkUrl(), 'rtmp://fixture.invalid/talk');
    assert.equal(talkRequests, 2);
    assert.equal(signIns, 2);
  } finally {
    await camera.shutdown();
    keychain.mock.restore();
    syncBuiltinESMExports();
  }
});

for (const recover of [true, false]) {
  test(`Q1557 a closed camera page recovers on the ${recover ? 'retry' : 'next move after a failed retry'}`, async (t) => {
    const f = fixture(t);
    realMotorMoves(f, '');
    const { api } = await f.bridge();
    assert.equal((await api('status')).status, 200);
    const flag = recover ? 'close-first-page' : 'close-all-pages';
    f.write(flag, '');
    const move = () => api('move', { dx: 10, trackAim: true });
    if (!recover) {
      const refused = await move();
      assert.equal(refused.status, 502);
      assert.match((await refused.json()).error, /page.*closed/);
      assert.equal(count(f, 'move-sent-false'), 1);
      assert.equal(count(f, 'move-request'), 0);
      assert.equal((await aimNow(api)).poseUnknown, undefined);
      rmSync(f.path(flag));
      await sleep(1100);
    }
    assert.equal((await move()).status, 200);
    assert.equal(count(f, 'sign-ins'), recover ? 2 : 3);
    assert.equal(count(f, 'move-request'), 1);
    assert.equal((await aimNow(api)).poseUnknown, undefined);
  });
}

test('Q1558 a legacy reset cannot erase a ticket issued after its read', async (t) => {
  const { api } = await fixture(t).bridge();
  const read = await aimNow(api);
  assert.equal((await api('move', { dx: 10, trackAim: true })).status, 200);
  const reset = await api('aim', {
    pan: 0,
    tilt: 0,
    settle: {
      boot: read.boot,
      revision: read.revision,
      tickets: [],
      reset: 'legacy-center',
    },
  });
  assert.equal(reset.status, 409);
  const current = await aimNow(api);
  assert.ok(current.revision > read.revision);
  assert.deepEqual(current.openMoves, [1]);
  assert.equal((await gotoAt(api, 0)).status, 409);
  // The same read still supplies the correct base for a named displacement.
  const settlement = {
    pan: 10,
    tilt: 0,
    settle: { boot: read.boot, revision: read.revision, tickets: [1] },
  };
  assert.equal((await api('aim', settlement)).status, 200);
  await sleep(1100);
  assert.equal((await api('move', { dx: 10, trackAim: true })).status, 200);
  // A coordinate write between the two nudges ends that compatibility.
  settlement.settle.tickets = [2];
  assert.equal((await api('aim', settlement)).status, 409);
  assert.deepEqual((await aimNow(api)).openMoves, [2]);
});

test('Q1559 downtime preserves a journaled ticket for replay at boot', async (t) => {
  const f = fixture(t);
  f.write(
    '.config/ghostjack/aim.json',
    JSON.stringify({
      pan: 0,
      tilt: 0,
      issued: 1,
      openMoves: [1],
      openMoveTimes: { 1: Date.now() - 120_000 },
      journal: [{ attempt: 'page-attempt-1', dx: 10, dy: 0, ticket: 1 }],
    }),
  );
  const { api } = await f.bridge();
  const read = await aimNow(api);
  assert.deepEqual(read.openMoves, [1]);
  assert.deepEqual(read.openAttempts, { 1: 'page-attempt-1' });
  assert.equal(read.poseUnknown, undefined);
  assert.equal(read.moveTimers, undefined);
  const replay = await api('aim', {
    pan: 10,
    tilt: 0,
    settle: { boot: read.boot, revision: read.revision, tickets: [1] },
  });
  assert.equal(replay.status, 200);
  const settled = await replay.json();
  assert.deepEqual([settled.pan, settled.openMoves], [10, []]);
  assert.equal((await gotoAt(api, 10)).status, 200);
  assert.equal(count(f, 'move-request'), 0);
});

test('Q1559 a second crash cannot renew grace and a newer ticket still gets its own replay window', async (t) => {
  const f = fixture(t);
  f.write(
    '.config/ghostjack/aim.json',
    JSON.stringify({ issued: 1, openMoves: [1] }),
  );
  let bridge = await f.bridge();
  assert.deepEqual((await aimNow(bridge.api)).openMoves, [1]);
  assert.equal(
    (await bridge.api('move', { dx: 10, trackAim: true, attempt: 'newer' }))
      .status,
    200,
  );
  await bridge.stop('SIGKILL');
  bridge = await f.bridge();
  await until(() => savedAim(f).poseUnknown === true);
  const read = await aimNow(bridge.api);
  assert.deepEqual(read.openMoves, [2]);
  assert.deepEqual(read.openAttempts, { 2: 'newer' });
  assert.equal(read.poseUnknown, true);
});

test('Q1560 eviction of a tracked nudge keeps goto blocked after all remaining tickets settle', async (t) => {
  const f = fixture(t);
  const ids = Array.from({ length: 32 }, (_, i) => i + 1);
  f.write(
    '.config/ghostjack/aim.json',
    JSON.stringify({ pan: 0, tilt: 0, issued: 32, openMoves: ids }),
  );
  const { api } = await f.bridge();
  assert.equal((await api('move', { dx: 10, trackAim: true })).status, 200);
  const read = await aimNow(api);
  assert.deepEqual(read.openMoves, [...ids.slice(1), 33]);
  assert.equal(read.poseUnknown, true);
  const settle = await api('aim', {
    pan: 320,
    tilt: 0,
    settle: {
      boot: read.boot,
      revision: read.revision,
      tickets: read.openMoves,
    },
  });
  assert.equal(settle.status, 200);
  const after = await settle.json();
  assert.deepEqual([after.openMoves, after.poseUnknown], [[], true]);
  assert.equal((await gotoAt(api, 320)).status, 409);
  assert.equal(count(f, 'move-request'), 1);
});

test('Q1527 a peer nudge still awaiting measurement blocks a goto planned from the old estimate', async (t) => {
  const f = fixture(t);
  f.write('fail-thumb', 'always');
  const { api } = await f.bridge();
  assert.equal((await gotoAt(api, 10)).settled, '0');
  await sleep(150);
  const nudge = await api('move', { dx: 10, trackAim: true, unmeasured: true });
  assert.equal(nudge.status, 200);
  await sleep(1150);
  const shared = await aimNow(api);
  assert.deepEqual([shared.pan, shared.unmeasured], [10, [1]]);
  const previews = count(f, 'snapshot-request');
  // The camera is a step past pan 10: the estimate cannot prove arrival.
  const refused = await gotoAt(api, 10);
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /unsettled/);
  assert.equal(count(f, 'snapshot-request'), previews);
  assert.equal(count(f, 'move-request'), 2);
  // Once the page publishes the measured endpoint, goto plans from it.
  const settled = await api('aim', {
    pan: 20,
    tilt: 0,
    settle: { boot: shared.boot, revision: shared.revision, tickets: [1] },
  });
  assert.equal(settled.status, 200);
  const back = await gotoAt(api, 10);
  assert.deepEqual([back.status, back.settled], [200, '0']);
  assert.equal(count(f, 'move-request'), 3);
});

for (const kind of ['move', 'travel']) {
  test(`Q1527 an untracked ${kind} leaves the shared pose unknown until a new pose is published`, async (t) => {
    const f = fixture(t);
    f.write('fail-thumb', 'always');
    const { api } = await f.bridge();
    assert.equal((await gotoAt(api, 10)).settled, '0');
    await sleep(150);
    const step = await api(kind, { dx: 10 });
    assert.equal(step.status, 200);
    if (kind === 'travel')
      await api('travel/done', { travelId: (await step.json()).travelId });
    await sleep(1150);
    const shared = await aimNow(api);
    assert.deepEqual([shared.pan, shared.poseUnknown], [10, true]);
    const previews = count(f, 'snapshot-request');
    const refused = await gotoAt(api, 10);
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /unknown/);
    assert.equal(count(f, 'snapshot-request'), previews);
    assert.equal(count(f, 'move-request'), 2);
    // A page or agent re-centers on where the camera really is.
    const centered = await api('aim', {
      pan: 20,
      tilt: 0,
      settle: { revision: shared.revision, tickets: [], reset: 'peer-center' },
    });
    assert.equal(centered.status, 200);
    assert.equal((await centered.json()).poseUnknown, undefined);
    const back = await gotoAt(api, 10);
    assert.deepEqual([back.status, back.settled], [200, '0']);
    assert.equal(count(f, 'move-request'), 3);
  });
}

test('Q1527 a tracked travel with a committed endpoint still allows goto', async (t) => {
  const f = fixture(t);
  f.write('fail-thumb', 'always');
  const { api } = await f.bridge();
  assert.equal((await gotoAt(api, 10)).settled, '0');
  await sleep(150);
  const trip = await (await api('travel', { dx: 10, trackAim: true })).json();
  assert.equal(trip.aim.pan, 20);
  assert.equal(trip.aim.poseUnknown, undefined);
  await api('travel/done', { travelId: trip.travelId });
  await sleep(1150);
  const previews = count(f, 'snapshot-request');
  // The bridge committed this endpoint itself and the page saw it arrive.
  const there = await gotoAt(api, 20);
  assert.deepEqual([there.status, there.settled], [200, '1']);
  assert.equal(count(f, 'snapshot-request'), previews);
  assert.equal(count(f, 'move-request'), 2);
});

test('Q1528 goto never plans across an open nudge, and a re-center keeps the pending target', async (t) => {
  const f = fixture(t);
  f.write('fail-thumb', 'always');
  let bridge = await f.bridge();
  assert.equal((await bridge.api('aim', { pan: 0, tilt: 0 })).status, 200);
  const nudge = await (
    await bridge.api('move', { dx: 10, trackAim: true })
  ).json();
  assert.equal(nudge.ticket, 1);
  await sleep(1100);
  // Ticket 1 is still open: the shared zero omits the nudge's +10.
  const refused = await gotoAt(bridge.api, 10);
  assert.equal(refused.status, 409);
  assert.equal(count(f, 'move-request'), 1);
  const { revision, boot } = await aimNow(bridge.api);
  const settle = await bridge.api('aim', {
    pan: 10,
    tilt: 0,
    settle: { boot, revision, tickets: [1] },
  });
  assert.equal(settle.status, 200);
  const trip = await gotoAt(bridge.api, 20);
  assert.deepEqual([trip.status, trip.settled], [200, '0']);
  assert.deepEqual(savedArrival(f), { pan: 20, tilt: 0 });
  await bridge.stop();
  bridge = await f.bridge();
  let previews = count(f, 'snapshot-request');
  assert.equal((await gotoAt(bridge.api, 20)).settled, '0');
  assert.ok(count(f, 'snapshot-request') >= previews + 2);
  const centered = await bridge.api('aim', {
    pan: 0,
    tilt: 0,
    settle: {
      revision: (await aimNow(bridge.api)).revision,
      tickets: [],
      reset: 'peer-center',
    },
  });
  assert.equal(centered.status, 200);
  assert.deepEqual(savedArrival(f), { pan: 0, tilt: 0 });
  previews = count(f, 'snapshot-request');
  assert.equal((await gotoAt(bridge.api, 0)).settled, '0');
  assert.ok(count(f, 'snapshot-request') >= previews + 2);
  assert.equal(count(f, 'move-request'), 2);
});

test('Q1528 a late ticket settlement corrects the pending target in the same write', async (t) => {
  const f = fixture(t);
  f.write('fail-thumb', 'always');
  // What an earlier bridge saved after a goto planned across open ticket 1:
  // the nudge's +10 then the goto's +10, recorded as pan 10.
  f.write(
    '.config/ghostjack/aim.json',
    JSON.stringify({
      updated: 1,
      revision: 5,
      issued: 1,
      openMoves: [1],
      unmeasured: [],
      journal: [],
      resets: [],
      pan: 10,
      tilt: 0,
      unconfirmedArrival: { pan: 10, tilt: 0 },
    }),
  );
  let bridge = await f.bridge();
  const { boot } = await aimNow(bridge.api);
  const corrected = await bridge.api('aim', {
    pan: 20,
    tilt: 0,
    settle: { boot, revision: 5, tickets: [1] },
  });
  assert.equal(corrected.status, 200);
  assert.deepEqual(savedArrival(f), { pan: 20, tilt: 0 });
  await bridge.stop();
  bridge = await f.bridge();
  let previews = count(f, 'snapshot-request');
  const there = await gotoAt(bridge.api, 20);
  assert.deepEqual([there.status, there.settled], [200, '0']);
  assert.ok(count(f, 'snapshot-request') >= previews + 2);
  const centered = await bridge.api('aim', {
    pan: 0,
    tilt: 0,
    settle: {
      revision: (await aimNow(bridge.api)).revision,
      tickets: [],
      reset: 'peer-center',
    },
  });
  assert.equal(centered.status, 200);
  // Never inverted to -10.
  assert.deepEqual(savedArrival(f), { pan: 0, tilt: 0 });
  previews = count(f, 'snapshot-request');
  assert.equal((await gotoAt(bridge.api, 0)).settled, '0');
  assert.ok(count(f, 'snapshot-request') >= previews + 2);
  assert.equal(count(f, 'move-request'), 0);
});

test('Q1529 a camera call that fails before sending the motor command keeps the pending arrival', async (t) => {
  const f = fixture(t);
  f.write('fail-thumb', 'always');
  failingMoves(f);
  let bridge = await f.bridge();
  assert.equal((await gotoAt(bridge.api, 10)).settled, '0');
  await sleep(150);
  f.write('move-fail', 'before');
  const failed = await bridge.api('move', { dx: 10, trackAim: true });
  assert.equal(failed.status, 502);
  assert.equal(existsSync(f.path('move-fail')), false);
  assert.deepEqual(savedArrival(f), { pan: 10, tilt: 0 });
  // The refused dispatch was numbered (Q1534), and the kept target carries
  // that number, so the restart below keeps it as current.
  assert.equal(savedAim(f).unconfirmedArrival.motion, savedAim(f).motion);
  assert.equal((await aimNow(bridge.api)).poseUnknown, undefined);
  await bridge.stop();
  bridge = await f.bridge();
  await sleep(1100);
  const previews = count(f, 'snapshot-request');
  const retry = await gotoAt(bridge.api, 10);
  assert.deepEqual([retry.status, retry.settled], [200, '0']);
  assert.ok(count(f, 'snapshot-request') >= previews + 2);
  assert.equal(count(f, 'move-request'), 1);
});

test('Q1529 a lost motor acknowledgment marks the pose unknown and keeps the guard', async (t) => {
  const f = fixture(t);
  f.write('fail-thumb', 'always');
  failingMoves(f);
  let bridge = await f.bridge();
  assert.equal((await gotoAt(bridge.api, 10)).settled, '0');
  await sleep(150);
  f.write('move-fail', 'after');
  const failed = await bridge.api('move', { dx: 10, trackAim: true });
  assert.equal(failed.status, 502);
  assert.equal(count(f, 'move-request'), 2);
  // The camera may have taken the step: guarded, and not a clean clear.
  assert.equal((await bridge.api('move', { dx: 10 })).status, 429);
  assert.equal(savedAim(f).poseUnknown, true);
  assert.deepEqual(savedArrival(f), { pan: 10, tilt: 0 });
  await bridge.stop();
  bridge = await f.bridge();
  await sleep(1100);
  const shared = await aimNow(bridge.api);
  assert.equal(shared.poseUnknown, true);
  const previews = count(f, 'snapshot-request');
  const refused = await gotoAt(bridge.api, 10);
  assert.equal(refused.status, 409);
  assert.equal(count(f, 'snapshot-request'), previews);
  assert.equal(count(f, 'move-request'), 2);
  const centered = await bridge.api('aim', {
    pan: 10,
    tilt: 0,
    settle: { revision: shared.revision, tickets: [], reset: 'peer-center' },
  });
  assert.equal(centered.status, 200);
  const after = await gotoAt(bridge.api, 10);
  assert.deepEqual([after.status, after.settled], [200, '0']);
  assert.equal(count(f, 'move-request'), 2);
});

for (const stage of ['preview', 'final snapshot']) {
  test(`Q1523a peer re-center during the ${stage} invalidates a same-target confirmation`, async (t) => {
    const f = fixture(t);
    f.write('fail-thumb', 'always');
    const { api } = await f.bridge();
    const target = { pan: 10, tilt: 0 };
    const first = await api('goto', target);
    assert.equal(first.headers.get('x-gj-settled'), '0');
    const { revision } = await (await api('aim')).json();
    const preview = stage === 'preview';
    const request = preview ? 'snapshot-request' : 'full-snapshot-request';
    const before = count(f, request);
    rmSync(f.path('fail-thumb'));
    f.write(preview ? 'snapshot-delay' : 'full-snapshot-delay', '220');
    const retry = api('goto', target);
    await until(() => count(f, request) > before);
    const reset = await api('aim', {
      pan: 0,
      tilt: 0,
      settle: { revision, tickets: [], reset: 'peer-center' },
    });
    assert.equal(reset.status, 200);
    const response = await retry;
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-gj-settled'), '0');
    assert.equal((await (await api('aim')).json()).pan, 0);
    const samples = count(f, 'snapshot-request');
    const centered = await api('goto', { pan: 0, tilt: 0 });
    assert.equal(centered.headers.get('x-gj-settled'), '1');
    assert.ok(count(f, 'snapshot-request') >= samples + 2);
    assert.equal(count(f, 'move-request'), 1);
  });
}

test('Q1511 a goto whose requester leaves stops taking previews but keeps the movement guard', async (t) => {
  const f = fixture(t);
  f.write('fail-thumb', 'always');
  const { api } = await f.bridge();
  const client = new AbortController();
  // A 14.5-second travel estimate: without cancellation it polls throughout.
  const trip = api('goto', { pan: 200, tilt: 0 }, client.signal).catch(
    (e) => e,
  );
  await until(() => existsSync(f.path('snapshot-request')));
  client.abort();
  assert.equal((await trip).name, 'AbortError');
  await sleep(300);
  const previews = statSync(f.path('snapshot-request')).size;
  await sleep(1200);
  assert.equal(statSync(f.path('snapshot-request')).size, previews);
  assert.equal(existsSync(f.path('full-snapshot-request')), false);
  // The trip was never confirmed, so a competing move still waits.
  assert.equal((await api('move', { dx: 10 })).status, 429);
  assert.equal(statSync(f.path('move-request')).size, 1);
});

test('Q1535 ticket settlement requires the boot that supplied the origin', async (t) => {
  const f = fixture(t);
  const first = await f.bridge();
  const { boot } = await (await first.api('aim')).json();
  await first.stop();
  const { api } = await f.bridge();
  const origin = await (await api('aim', { pan: 40, tilt: 0 })).json();
  assert.notEqual(origin.boot, boot);
  const { ticket } = await (
    await api('move', {
      dx: -4,
      trackAim: true,
      unmeasured: true,
      attempt: 'new-step',
    })
  ).json();
  const file = f.path('.config/ghostjack/aim.json');
  const before = readFileSync(file, 'utf8');
  for (const suppliedBoot of [boot, undefined]) {
    const result = await api('aim', {
      pan: 50,
      tilt: 0,
      settle: {
        boot: suppliedBoot,
        revision: origin.revision,
        tickets: [ticket],
      },
    });
    assert.equal(result.status, 409);
    assert.deepEqual((await result.json()).unmeasured, [ticket]);
    assert.equal(readFileSync(file, 'utf8'), before);
  }
});

test('Q1536 equal counters on a new boot reject relative survey travel before any camera call', async (t) => {
  const f = fixture(t);
  const first = await f.bridge();
  const origin = await (await first.api('aim', { pan: 0, tilt: 0 })).json();
  const expectedAim = {
    boot: origin.boot,
    revision: origin.revision,
    issued: origin.issued,
    accountedMoves: origin.openMoves,
  };
  await first.stop();
  const file = '.config/ghostjack/aim.json';
  const disk = JSON.parse(readFileSync(f.path(file)));
  f.write(file, JSON.stringify({ ...disk, pan: 40 }));
  const { api } = await f.bridge();
  const current = await (await api('aim')).json();
  assert.notEqual(current.boot, origin.boot);
  assert.deepEqual(
    [current.revision, current.issued, current.openMoves],
    [expectedAim.revision, expectedAim.issued, expectedAim.accountedMoves],
  );
  const travel = { dx: 10, trackAim: true, expectedAim };
  assert.equal((await api('travel', travel)).status, 409);
  assert.equal(count(f, 'move-request'), 0);
  assert.deepEqual(await (await api('aim')).json(), current);
  expectedAim.boot = current.boot;
  assert.equal((await api('travel', travel)).status, 200);
  assert.equal(count(f, 'move-request'), 1);
});

// The goto's private pending target, read straight from the fixture's disk.
const diskAim = (f) =>
  JSON.parse(readFileSync(f.path('.config/ghostjack/aim.json'), 'utf8'));
const pending = (f) => {
  const marker = diskAim(f).unconfirmedArrival;
  return marker && { pan: marker.pan, tilt: marker.tilt };
};
async function gotoResult(api, pan, tilt) {
  const response = await api('goto', { pan, tilt, width: 320 });
  await response.arrayBuffer();
  return {
    status: response.status,
    pan: response.headers.get('x-gj-pan'),
    tilt: response.headers.get('x-gj-tilt'),
    settled: response.headers.get('x-gj-settled'),
  };
}

for (const previews of ['matching', 'timed out']) {
  test(`Q1530 a re-center before the camera acknowledges a goto rebases its endpoint (${previews} previews)`, async (t) => {
    const f = fixture(t);
    if (previews === 'timed out') f.write('fail-thumb', 'always');
    const { api } = await f.bridge();
    assert.equal((await api('aim', { pan: 40, tilt: 20 })).status, 200);
    f.write('move-delay', '600');
    const trip = gotoResult(api, 50, 16);
    await until(() => existsSync(f.path('move-request')));
    const { revision } = await (await api('aim')).json();
    const reset = await api('aim', {
      pan: 0,
      tilt: 0,
      settle: { revision, tickets: [], reset: 'peer-center' },
    });
    assert.equal(reset.status, 200);
    // The reset landed between dispatch and acknowledgment.
    assert.equal(existsSync(f.path('move-ack')), false);
    const result = await trip;
    // The commanded (+10, -4) displacement, in the re-centered coordinates.
    assert.deepEqual(result, {
      status: 200,
      pan: '10',
      tilt: '-4',
      settled: previews === 'matching' ? '1' : '0',
    });
    const shared = await (await api('aim')).json();
    assert.deepEqual([shared.pan, shared.tilt], [10, -4]);
    assert.ok(shared.resets.includes('peer-center'));
    assert.deepEqual(
      pending(f),
      previews === 'matching' ? undefined : { pan: 10, tilt: -4 },
    );
    assert.equal(count(f, 'move-request'), 1);
  });
}

test('Q1531 a delayed Find result cannot rename a spot a peer moved away from after a 409', async (t) => {
  const f = fixture(t);
  f.write('fail-thumb', 'always');
  const { api } = await f.bridge();
  // Find limits measured this center and read these counters at Start.
  const measured = await (await api('aim', { pan: 0, tilt: 0 })).json();
  const peer = await gotoResult(api, 10, 0);
  assert.deepEqual([peer.status, peer.settled], [200, '0']);
  await sleep(1150);
  const find = (revision) =>
    api('aim', {
      pan: 0,
      tilt: 0,
      panMin: -100,
      panMax: 100,
      tiltMin: -40,
      tiltMax: 40,
      settle: {
        revision,
        boot: measured.boot,
        tickets: [],
        reset: 'find-1',
        measuredThrough: measured.issued,
        untracked: measured.untracked,
      },
    });
  const first = await find(measured.revision);
  assert.equal(first.status, 409);
  const { revision } = await first.json();
  // The page rebases its reset ID on the returned revision and tries again.
  const retry = await find(revision);
  assert.equal(retry.status, 409);
  const shared = await retry.json();
  assert.equal(shared.pan, 10);
  assert.equal(shared.resets.includes('find-1'), false);
  assert.deepEqual(pending(f), { pan: 10, tilt: 0 });
  // The camera is still at the peer's target, not at a renamed center.
  const back = await gotoResult(api, 0, 0);
  assert.equal(back.status, 200);
  assert.equal(count(f, 'move-request'), 2);
});

for (const axis of ['pan', 'tilt']) {
  test(`Q1532 an out-of-range ${axis} goto is refused before the motor moves`, async (t) => {
    const f = fixture(t);
    f.write('fail-thumb', 'always');
    const { api } = await f.bridge();
    const at = (n) => (axis === 'pan' ? [n, 0] : [0, n]);
    const [pan, tilt] = at(99990);
    assert.equal((await api('aim', { pan, tilt })).status, 200);
    const first = await gotoResult(api, ...at(100000));
    assert.deepEqual([first.status, first.settled], [200, '0']);
    const target = { pan: at(100000)[0], tilt: at(100000)[1] };
    assert.deepEqual(pending(f), target);
    await sleep(1150);
    const beyond = await api('goto', {
      pan: at(100001)[0],
      tilt: at(100001)[1],
    });
    assert.equal(beyond.status, 400);
    assert.equal(count(f, 'move-request'), 1);
    assert.deepEqual(pending(f), target);
    const previews = count(f, 'snapshot-request');
    const retry = await gotoResult(api, ...at(100000));
    assert.deepEqual([retry.status, retry.settled], [200, '0']);
    assert.ok(count(f, 'snapshot-request') >= previews + 2);
    assert.equal(count(f, 'move-request'), 1);
  });
}

const legacyAim = {
  updated: 1,
  revision: 3,
  issued: 0,
  openMoves: [],
  unmeasured: [],
  journal: [],
  resets: [],
};
for (const [saved, goal, expect] of [
  [{ pan: '7', tilt: 0, unconfirmedArrival: true }, [7, 0], 'refused'],
  [
    { pan: 7, tilt: 0, unmeasured: null, unconfirmedArrival: true },
    [8, 0],
    'evicted',
  ],
  [{ pan: 7, tilt: 0, unconfirmedArrival: { pan: 7 } }, [7, 0], 'waited'],
  [{ pan: 7, unconfirmedArrival: true }, [7, 0], 'waited'],
]) {
  test(`Q1533 a saved aim record ${JSON.stringify(saved)} is validated before use`, async (t) => {
    const f = fixture(t);
    f.write('fail-thumb', 'always');
    const record = { ...legacyAim, ...saved };
    if (!('tilt' in saved)) delete record.tilt;
    f.write('.config/ghostjack/aim.json', JSON.stringify(record));
    const { api } = await f.bridge();
    const shared = await (await api('aim')).json();
    assert.equal(shared.unconfirmedArrival, undefined);
    const result = await gotoResult(api, ...goal);
    if (expect === 'refused') {
      // An unusable saved coordinate is unknown, never a string to add to.
      assert.equal(result.status, 409);
      assert.equal(count(f, 'move-request'), 0);
      assert.equal(count(f, 'snapshot-request'), 0);
      assert.equal(shared.poseUnknown, true);
      assert.equal(shared.pan, undefined);
      // Publishing a position recovers it.
      assert.equal((await api('aim', { pan: 7, tilt: 0 })).status, 200);
      const after = await (await api('aim')).json();
      assert.equal(after.poseUnknown, undefined);
      const recovered = await gotoResult(api, 7, 0);
      assert.deepEqual(
        [recovered.status, recovered.pan, recovered.settled],
        [200, '7', '1'],
      );
    } else if (expect === 'evicted') {
      // Bad ticket metadata becomes an evicted (unmeasured) mark, and goto
      // will not plan from an evicted estimate (Q1527): refused, unmoved.
      assert.deepEqual(shared.unmeasured, []);
      assert.equal(shared.evictedUnmeasured, true);
      assert.equal(result.status, 409);
      assert.equal(count(f, 'move-request'), 0);
      assert.equal(count(f, 'snapshot-request'), 0);
    } else {
      // An incomplete or legacy marker still waits at the saved pose.
      assert.deepEqual(
        [result.status, result.pan, result.tilt, result.settled],
        [200, '7', '0', '0'],
      );
      assert.ok(count(f, 'snapshot-request') >= 2);
      assert.equal(count(f, 'move-request'), 0);
    }
  });
}

// Q1527's poseUnknown and Q1533's validated loader met in one merge: the
// loader must carry the flag through, keep the saved estimate it applies to,
// and leave clearing to a published pose.
for (const flag of [true, false, null, 1]) {
  test(`Q1527 Q1533 a saved poseUnknown ${JSON.stringify(flag)} survives aim.json validation`, async (t) => {
    const f = fixture(t);
    f.write('fail-thumb', 'always');
    f.write(
      '.config/ghostjack/aim.json',
      JSON.stringify({ ...legacyAim, pan: 10, tilt: 0, poseUnknown: flag }),
    );
    const { api } = await f.bridge();
    const shared = await aimNow(api);
    assert.deepEqual(
      [shared.pan, shared.tilt, shared.poseUnknown],
      [10, 0, true],
    );
    const refused = await gotoResult(api, 10, 0);
    assert.equal(refused.status, 409);
    assert.equal(count(f, 'move-request'), 0);
    assert.equal(count(f, 'snapshot-request'), 0);
    // An ordinary settled save can still omit the step: still unknown.
    const saved = await api('aim', {
      pan: 10,
      tilt: 0,
      settle: { revision: shared.revision, tickets: [] },
    });
    assert.equal(saved.status, 200);
    assert.equal((await saved.json()).poseUnknown, true);
    assert.equal(savedAim(f).poseUnknown, true);
    // A re-center publishes a pose goto can plan from again.
    const centered = await api('aim', {
      pan: 10,
      tilt: 0,
      settle: {
        revision: shared.revision + 1,
        tickets: [],
        reset: 'merge-center',
      },
    });
    assert.equal(centered.status, 200);
    assert.equal((await centered.json()).poseUnknown, undefined);
    assert.equal(savedAim(f).poseUnknown, undefined);
    const there = await gotoResult(api, 10, 0);
    assert.deepEqual([there.status, there.settled], [200, '1']);
    assert.equal(count(f, 'move-request'), 0);
  });
}

test('Q1534 a failed aim write and restart cannot resurrect a retired pending target', async (t) => {
  const f = fixture(t);
  f.write('fail-thumb', 'always');
  const first = await f.bridge();
  const timedOut = await gotoResult(first.api, 10, 0);
  assert.equal(timedOut.settled, '0');
  assert.deepEqual(pending(f), { pan: 10, tilt: 0 });
  mkdirSync(f.path('.config/ghostjack/aim.json.tmp'));
  const sent = await first.api('travel', { dx: 10 });
  assert.equal(sent.status, 200);
  const { travelId } = await sent.json();
  await first.stop('SIGKILL');
  rmSync(f.path('.config/ghostjack/aim.json.tmp'), { recursive: true });
  // The retired target is still on disk: the retry never landed.
  assert.deepEqual(pending(f), { pan: 10, tilt: 0 });
  const { api } = await f.bridge();
  const restored = await (await api('aim')).json();
  assert.equal(restored.trip?.travelId, travelId);
  assert.equal(pending(f), undefined);
  // The untracked trip's endpoint was never published: unknown, not pan 10.
  assert.equal(restored.poseUnknown, true);
  await sleep(1300);
  const previews = count(f, 'snapshot-request');
  const retry = await gotoResult(api, 10, 0);
  assert.equal(retry.status, 409);
  assert.equal(count(f, 'snapshot-request'), previews);
  assert.equal(count(f, 'move-request'), 2);
  // A newly published pose has no pending target to wait on.
  assert.equal((await api('aim', { pan: 20, tilt: 0 })).status, 200);
  const there = await gotoResult(api, 20, 0);
  assert.deepEqual([there.status, there.settled], [200, '1']);
  assert.equal(count(f, 'snapshot-request'), previews);
  assert.equal(count(f, 'move-request'), 2);
});

test('Q1520 a restart keeps the guard of an acknowledged goto whose requester left', async (t) => {
  const f = fixture(t);
  f.write('fail-thumb', 'always');
  const first = await f.bridge();
  const client = new AbortController();
  // A 14.5-second travel estimate, acknowledged before the first preview.
  const trip = first
    .api('goto', { pan: 200, tilt: 0 }, client.signal)
    .catch((e) => e);
  await until(() => existsSync(f.path('snapshot-request')));
  client.abort();
  assert.equal((await trip).name, 'AbortError');
  assert.equal((await first.api('move', { dx: 10 })).status, 429);
  assert.deepEqual(await first.stop('SIGTERM'), [0, null]);
  const second = await f.bridge();
  assert.equal((await second.api('move', { dx: 10 })).status, 429);
  assert.equal((await second.api('travel', { dx: 10 })).status, 429);
  assert.equal((await (await second.api('aim')).json()).pan, 200);
  assert.equal(count(f, 'move-request'), 1);
});

test('Q1520 a restart before the camera acknowledges a trip guards its full estimate', async (t) => {
  const f = fixture(t);
  f.write('move-delay', '5000');
  const first = await f.bridge();
  const pending = first.api('travel', { dx: 20 }).catch((e) => e);
  await until(() => existsSync(f.path('move-request')));
  await first.stop('SIGKILL');
  await pending;
  rmSync(f.path('move-delay'));
  const second = await f.bridge();
  const started = performance.now();
  // The camera may have taken the step just before the crash: dx 20 (an
  // estimate of 1900 ms) is guarded again from the new process's startup.
  assert.equal((await second.api('move', { dx: 10 })).status, 429);
  const { trip } = await (await second.api('aim')).json();
  assert.match(trip?.travelId ?? '', /^[0-9a-f]{12}$/);
  assert.ok(trip.remainingMs > 500 && trip.remainingMs <= 1900);
  assert.equal(count(f, 'move-request'), 1);
  // Restoring gave it an end: another restart cannot extend it again.
  assert.deepEqual(await second.stop('SIGTERM'), [0, null]);
  const third = await f.bridge();
  const again = (await (await third.api('aim')).json()).trip;
  assert.ok(!again || again.remainingMs < trip.remainingMs);
  // It expires on its own; nothing has to retire it by hand.
  await sleep(Math.max(0, 2000 - (performance.now() - started)));
  assert.equal((await third.api('move', { dx: 10 })).status, 200);
  assert.equal(count(f, 'move-request'), 2);
});

test('Q1520 a trip restored after a restart ends on its matching arrival', async (t) => {
  const f = fixture(t);
  const first = await f.bridge();
  const sent = await first.api('travel', { dx: 80 }); // a 6.1 s estimate
  assert.equal(sent.status, 200);
  const { travelId } = await sent.json();
  assert.deepEqual(await first.stop('SIGTERM'), [0, null]);
  const second = await f.bridge();
  assert.equal((await second.api('move', { dx: 10 })).status, 429);
  const { trip } = await (await second.api('aim')).json();
  assert.equal(trip?.travelId, travelId);
  await second.api('travel/done', { travelId: 'stale' });
  await sleep(1100);
  assert.equal((await second.api('move', { dx: 10 })).status, 429);
  await second.api('travel/done', { travelId });
  await sleep(1100);
  assert.equal((await second.api('move', { dx: 10 })).status, 200);
  assert.equal(count(f, 'move-request'), 2);
});

for (const leave of [true, false]) {
  test(`Q1512 a stalled final goto conversion ${leave ? 'dies with its departed requester' : 'times out for a waiting requester'}`, async (t) => {
    const f = fixture(t);
    f.write('fail-thumb', 'always');
    f.write('stall-reshape', '');
    const alive = (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const pid = () => Number(readFileSync(f.path('reshape-pid'), 'utf8'));
    t.after(() => {
      if (existsSync(f.path('reshape-pid')) && alive(pid()))
        process.kill(pid(), 'SIGKILL');
    });
    // The waiting case gets a short conversion limit; the leaving case keeps
    // the default (far longer than this test waits).
    const { api } = await f.bridge(
      undefined,
      leave ? {} : { GJ_RESHAPE_MS: '400' },
    );
    const client = new AbortController();
    const started = performance.now();
    const trip = api('goto', { pan: 10, tilt: 0 }, client.signal).catch(
      (e) => e,
    );
    await until(() => existsSync(f.path('reshape-pid')));
    assert.ok(alive(pid()));
    if (leave) {
      client.abort();
      assert.equal((await trip).name, 'AbortError');
      await until(() => !alive(pid()), 1500);
    } else {
      const response = await trip;
      assert.equal(response.status, 504);
      assert.deepEqual(await response.json(), {
        error: 'image conversion timed out',
      });
      assert.ok(performance.now() - started < 5000);
      await until(() => !alive(pid()), 1500);
    }
  });
}

test('GJR-05 aim, move, travel and night require a JSON object', async (t) => {
  const { api } = await fixture(t).bridge();
  for (const route of ['aim', 'move', 'travel', 'night']) {
    for (const body of ['null', '', '[]', 'false', '7', '"night"']) {
      const response = await api(route, body);
      assert.equal(
        response.status,
        400,
        `${route} with body ${JSON.stringify(body)}`,
      );
      assert.deepEqual(await response.json(), { error: 'JSON object needed' });
    }
  }
});

test('GJR-05 follow-up: image and mic settings reject null, strings and NaN but keep zero', async (t) => {
  const f = fixture(t);
  // The real camera.mjs turns Number(null) into 0, so the fake does as well.
  f.write(
    'settings-camera.mjs',
    `import { appendFileSync } from 'node:fs';
export * from './camera.mjs';
const conf = { brightness: 63, contrast: 50, saturation: 50, sharpness: 5 };
let level = 57;
const n = (v, hi) => Math.max(0, Math.min(hi, Math.round(Number(v))));
const mark = () => appendFileSync(new URL('settings-set', import.meta.url), '1');
export const info = async () => ({ image: { ...conf }, mic: { level } });
export async function setImage(p) {
  mark();
  for (const k of Object.keys(p)) conf[k] = n(p[k], k === 'sharpness' ? 10 : 100);
  return { ...conf };
}
export async function setMic(v) {
  mark();
  return (level = n(v, 100));
}
`,
  );
  const { api } = await f.bridge(undefined, {
    GJ_FAKE_CAMERA: f.path('settings-camera.mjs'),
  });
  const original = await (await api('info')).json();
  assert.deepEqual(original.mic, { level: 57 });
  assert.equal(original.image.brightness, 63);
  const bad = [null, '', '57', 'loud', 'NaN'];
  for (const value of bad) {
    for (const [route, body] of [
      ['mic', { level: value }],
      ['image', { brightness: value }],
      ['image', { contrast: 40, brightness: value }],
    ]) {
      const response = await api(route, JSON.stringify(body));
      assert.equal(response.status, 400, `${route} ${JSON.stringify(body)}`);
    }
  }
  // JSON has no NaN; a bare NaN token is not valid JSON either.
  assert.equal((await api('mic', '{"level":NaN}')).status, 400);
  assert.equal((await api('mic', {})).status, 400);
  assert.equal((await api('image', {})).status, 400);
  assert.equal(count(f, 'settings-set'), 0);
  assert.deepEqual(await (await api('info')).json(), original);
  // Zero is a real setting and passes through untouched.
  const mic = await api('mic', { level: 0 });
  assert.equal(mic.status, 200);
  assert.deepEqual(await mic.json(), { level: 0 });
  const image = await api('image', { brightness: 0 });
  assert.equal(image.status, 200);
  assert.equal((await image.json()).brightness, 0);
  assert.equal(count(f, 'settings-set'), 2);
});

test('Q1497 travel/done rejects a literal JSON null', async (t) => {
  const { api } = await fixture(t).bridge();
  const response = await api('travel/done', 'null');
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'JSON object needed' });
});

test('Q1514 travel/done requires a body and leaves unmatched travel guarded', async (t) => {
  const f = fixture(t);
  const { api } = await f.bridge();
  assert.equal((await api('travel', { dx: 80 })).status, 200);
  const missing = await api('travel/done', '');
  assert.equal(missing.status, 400);
  assert.deepEqual(await missing.json(), { error: 'JSON object needed' });
  for (const body of [{}, { travelId: 'stale' }]) {
    const response = await api('travel/done', body);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
  }
  // Past the 1 s completion cooldown but still inside the 6.1 s trip guard.
  await sleep(1100);
  assert.equal((await api('move', { dx: 10 })).status, 429);
  assert.equal(count(f, 'move-request'), 1);
});

for (const endpoint of ['move', 'travel']) {
  test(`Q1259 ${endpoint} preserves an unknown dispatch after a consumed move loses its acknowledgment and the bridge restarts`, async (t) => {
    const f = fixture(t);
    const attempt = `${endpoint}-lost-ack`;
    f.write(
      'camera.mjs',
      `
      import assert from 'node:assert/strict';
      import { readFileSync, writeFileSync } from 'node:fs';
      const file = (name) => new URL(name, import.meta.url);
      export async function move(dx, dy) {
        const fences = JSON.parse(readFileSync(file('.config/ghostjack/movement-dispatches.json')));
        assert.ok(fences.includes('${attempt}'), 'fence is durable before the camera consumes the move');
        writeFileSync(file('displacement.json'), JSON.stringify({ pan: dx, tilt: dy }));
        throw new Error('simulated acknowledgment lost after camera queued move');
      }
      export const shutdown = async () => {};
    `,
    );
    const first = await f.bridge();
    const response = await first.api(endpoint, {
      dx: 10,
      dy: 0,
      trackAim: true,
      attempt,
    });
    assert.equal(response.status, 502);
    assert.match((await response.json()).error, /acknowledgment lost/);
    assert.deepEqual(JSON.parse(readFileSync(f.path('displacement.json'))), {
      pan: 10,
      tilt: 0,
    });
    await sleep(endpoint === 'travel' ? 1300 : 1100);
    const check = async (api) => {
      const result = await api(`${endpoint}/reconcile`, { attempt });
      assert.equal(result.status, 200);
      assert.deepEqual(await result.json(), {
        outcome: 'unknown',
        receipt: null,
      });
      const aim = await (await api('aim')).json();
      assert.deepEqual([aim.issued, aim.openMoves], [0, []]);
      assert.equal((await api(endpoint, { dx: 10, attempt })).status, 409);
    };
    await check(first.api);
    await first.stop('SIGKILL');
    const second = await f.bridge();
    await check(second.api);
    assert.deepEqual(JSON.parse(readFileSync(f.path('displacement.json'))), {
      pan: 10,
      tilt: 0,
    });
  });
}

test('Q1259 a failed durable dispatch fence never calls the camera and reconciles as not-dispatched', async (t) => {
  const f = fixture(t);
  mkdirSync(f.path('.config/ghostjack/movement-dispatches.json.tmp'));
  const { api, stop } = await f.bridge();
  const attempt = 'fence-write-failed';
  assert.equal(
    (await api('move', { dx: 10, trackAim: true, attempt })).status,
    502,
  );
  assert.equal(existsSync(f.path('move-request')), false);
  const result = await api('move/reconcile', { attempt });
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), {
    outcome: 'not-dispatched',
    receipt: null,
  });
  // The refused step leaves no movement guard behind, even after a restart.
  assert.deepEqual(await stop('SIGTERM'), [0, null]);
  const restarted = await f.bridge();
  assert.equal((await restarted.api('move', { dx: 10 })).status, 200);
  assert.equal(count(f, 'move-request'), 1);
});

test('Q1259 an accepted receipt is explicit and an unwritten receipt cannot retire its durable fence', async (t) => {
  const f = fixture(t);
  mkdirSync(f.path('.config/ghostjack/aim.json.tmp'));
  const first = await f.bridge();
  const accepted = await first.api('move', {
    dx: 10,
    trackAim: true,
    attempt: 'accepted-memory-only',
  });
  assert.equal(accepted.status, 200);
  const receipt = await accepted.json();
  await sleep(1100);
  const result = await first.api('move/reconcile', {
    attempt: 'accepted-memory-only',
  });
  assert.deepEqual(await result.json(), { outcome: 'accepted', receipt });
  assert.equal(
    (
      await first.api('move', {
        dx: 10,
        trackAim: true,
        attempt: 'second-memory-only',
      })
    ).status,
    200,
  );
  assert.deepEqual(
    JSON.parse(
      readFileSync(f.path('.config/ghostjack/movement-dispatches.json')),
    ),
    ['accepted-memory-only', 'second-memory-only'],
  );
  await first.stop('SIGKILL');
  const second = await f.bridge();
  // The second move's one-second guard survives the restart (Q1520).
  await sleep(1100);
  const restored = await second.api('move/reconcile', {
    attempt: 'accepted-memory-only',
  });
  assert.deepEqual(await restored.json(), {
    outcome: 'unknown',
    receipt: null,
  });
});

test('Q936 recording startup reserves the stream and releases it on failure and completion', async (t) => {
  const f = fixture(t);
  f.write('stream-delay', '400');
  f.write('stream-error', '');
  const { api } = await f.bridge();
  const start = api('record/scoped/start', {});
  await until(() => existsSync(f.path('stream-request')));
  const attempts = await Promise.all([
    api('listen', { seconds: 1 }),
    api('clip', { seconds: 1 }),
    api('record/scoped/start', {}),
  ]);
  assert.equal((await start).status, 502);
  assert.deepEqual(
    attempts.map((r) => r.status),
    [409, 409, 409],
  );
  assert.equal(statSync(f.path('stream-request')).size, 1);
  rmSync(f.path('stream-error'));
  assert.equal((await api('record/scoped/start', {})).status, 202);
  await until(async () => !(await (await api('record')).json()).recording);
  assert.equal((await api('listen', { seconds: 1 })).status, 200);
});

test('Q1086 a delayed stop retrieves its finished clip without stopping the next clip', async (t) => {
  const f = fixture(t);
  f.write('recording', '');
  const { api } = await f.bridge(undefined, { GJ_REC_MAX: '5' });
  const first = await (await api('record/scoped/start', {})).json();
  // The first synthetic encoder exits naturally, as it does at the cap.
  await sleep(5200);
  assert.equal((await (await api('record')).json()).recording, null);
  const second = await (await api('record/scoped/start', {})).json();
  assert.notEqual(first.id, second.id);
  assert.equal((await api('record/stop', {})).status, 400);
  const stale = await api(`record/${first.id}/stop`, {});
  assert.equal(stale.status, 200);
  const finished = await stale.json();
  assert.equal(finished.id, first.id);
  assert.equal(finished.capped, true);
  assert.deepEqual(
    await (await api('record/stop', { id: first.id })).json(),
    finished,
  );
  assert.equal((await (await api('record')).json()).recording.id, second.id);
  assert.equal((await api(`record/${first.id}`)).status, 200);
  assert.equal((await api('record/stop', { id: 'abcdef123456' })).status, 404);
});

for (const how of ['SIGKILL', 'exit 1']) {
  test(`8388996-F2 an encoder ended by ${how} after writing 2 KB never yields a ready clip`, async (t) => {
    const f = fixture(t);
    if (how === 'SIGKILL') f.write('stubborn', '');
    else f.write('encoder-exit', '1');
    const { api } = await f.bridge();
    const { id } = await (await api('record/scoped/start', {})).json();
    const file = f.path(`captures/rec-${id}.mp4`);
    if (how === 'SIGKILL') {
      await until(() => existsSync(f.path('encoder-pid')));
      assert.ok(statSync(file).size > 1000);
      process.kill(Number(readFileSync(f.path('encoder-pid'))), 'SIGKILL');
    }
    await until(async () => !(await (await api('record')).json()).recording);
    const receipt = await (await api(`record/${id}/stop`, {})).json();
    assert.equal(receipt.status, 'failed');
    assert.match(receipt.error, how === 'SIGKILL' ? /SIGKILL/ : /exited 1/);
    assert.equal((await api(`record/${id}`)).status, 404);
    assert.equal(existsSync(file), false);
  });
}

test('8388996-F2 with real ffmpeg a killed encoder is discarded and a clean Stop stays playable', async (t) => {
  const f = fixture(t);
  // Ignore the camera input and encode a local test pattern in real time,
  // writing each packet as it goes so a kill leaves a sizable partial file.
  f.write(
    'real-encoder',
    `#!/bin/sh
for output do :; done
echo $$ > encoder-pid
exec "${ffmpeg}" -hide_banner -loglevel error -re -f lavfi \
  -i testsrc=size=320x240:rate=25 -c:v mpeg4 -q:v 2 -t 30 \
  -flush_packets 1 -movflags +faststart -y "$output"
`,
  );
  chmodSync(f.path('real-encoder'), 0o755);
  const { api } = await f.bridge(f.path('real-encoder'));
  const record = async () => {
    rmSync(f.path('encoder-pid'), { force: true });
    const { id } = await (await api('record/scoped/start', {})).json();
    const file = f.path(`captures/rec-${id}.mp4`);
    await until(() => existsSync(file) && statSync(file).size > 1000, 10000);
    return id;
  };
  const killed = await record();
  process.kill(Number(readFileSync(f.path('encoder-pid'))), 'SIGKILL');
  await until(async () => !(await (await api('record')).json()).recording);
  const lost = await (await api(`record/${killed}/stop`, {})).json();
  assert.equal(lost.status, 'failed');
  assert.match(lost.error, /SIGKILL/);
  assert.equal((await api(`record/${killed}`)).status, 404);

  const kept = await record();
  const receipt = await (await api(`record/${kept}/stop`, {})).json();
  assert.equal(receipt.status, 'ready');
  const download = await api(`record/${kept}`);
  assert.equal(download.status, 200);
  const copy = f.path('downloaded.mp4');
  writeFileSync(copy, Buffer.from(await download.arrayBuffer()));
  const duration = execFileSync(
    ffmpeg.replace(/ffmpeg$/, 'ffprobe'),
    ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', copy],
    { encoding: 'utf8' },
  );
  assert.ok(Number(duration) > 0, duration);
});

test('8388996-F3 a stalled stream ends at the wall-clock deadline and frees the camera', async (t) => {
  const f = fixture(t);
  // Accepts the RTSP connection and never answers, so no media arrives.
  const sockets = new Set();
  const rtsp = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
  }).listen(0, '127.0.0.1');
  await once(rtsp, 'listening');
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    rtsp.close();
  });
  f.write('stream-url', `rtsp://127.0.0.1:${rtsp.address().port}/live`);
  const previous = process.env.GJ_REC_MAX;
  process.env.GJ_REC_MAX = '5';
  let rec;
  try {
    rec = await f.load('record.mjs', ffmpeg);
  } finally {
    if (previous === undefined) delete process.env.GJ_REC_MAX;
    else process.env.GJ_REC_MAX = previous;
  }
  t.after(() => rec.cleanup());
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const connected = once(rtsp, 'connection');
  const first = await rec.start();
  assert.equal(first.max, 5);
  await connected;
  assert.throws(() => rec.reserveCapture(), { code: 409 });
  // ffmpeg's -t cannot advance without media; only the bridge's clock can.
  t.mock.timers.tick((5 + rec.DEADLINE_GRACE_SECONDS) * 1000 - 1);
  assert.equal(rec.view(rec.get(first.id)).status, 'recording');
  t.mock.timers.tick(1); // the deadline takes the bounded Stop path ('q')
  t.mock.timers.tick(8000); // then SIGINT, which ffmpeg honors while waiting
  await rec.get(first.id).done;
  assert.equal(rec.view(rec.get(first.id)).status, 'failed');
  assert.equal(rec.state().recording, null);
  // A later capture starts without any operator Stop.
  const second = await rec.start();
  assert.equal(second.status, 'recording');
  assert.notEqual(second.id, first.id);
});

test('Q1104 invalid stop bodies leave the active recording running', async (t) => {
  const f = fixture(t);
  f.write('recording', '');
  const { api } = await f.bridge();
  const start = await api('record/scoped/start', {});
  assert.equal(start.status, 202);
  const { id } = await start.json();
  for (const [body, expected] of [
    ['{', 400],
    [{ id: 'a'.repeat(4100) }, 413],
  ]) {
    assert.equal((await api('record/stop', body)).status, expected);
    const { recording } = await (await api('record')).json();
    assert.equal(recording.id, id);
    assert.equal(recording.status, 'recording');
  }
});

test('Q1101 a start receipt identifies the accepted clip and fences a late start', async (t) => {
  const f = fixture(t);
  f.write('stream-delay', '300');
  const { api } = await f.bridge();
  const reconcile = async (attempt) =>
    (await api('record/reconcile', { attempt })).json();
  assert.equal((await reconcile('late')).clip, null);
  assert.equal(
    (await api('record/scoped/start', { attempt: 'late' })).status,
    409,
  );
  const pending = api('record/scoped/start', { attempt: 'pending' });
  await until(() => existsSync(f.path('stream-request')));
  assert.equal((await reconcile('pending')).clip, null);
  assert.equal((await pending).status, 409);
  assert.deepEqual(readdirSync(f.path('captures')).sort(), [
    '.ghostjack-lock',
    '.ghostjack-validated',
  ]);
  const accepted = await (
    await api('record/scoped/start', { attempt: 'accepted' })
  ).json();
  assert.equal((await reconcile('accepted')).clip.id, accepted.id);
  assert.equal((await reconcile('unrelated')).clip, null);
  await until(
    async () => (await reconcile('accepted')).clip.status === 'ready',
  );
  assert.equal((await api(`record/${accepted.id}`)).status, 200);
});

test('Q1093 a legacy start is refused before requesting a stream', async (t) => {
  const f = fixture(t);
  const { api } = await f.bridge();
  assert.equal((await api('record/start', {})).status, 426);
  assert.equal((await api('record/stop', {})).status, 400);
  assert.equal((await (await api('record')).json()).recording, null);
  assert.equal(existsSync(f.path('stream-request')), false);
});

test(
  'Q1096 concurrent stops discard a stubborn encoder and release capture',
  { timeout: 16000 },
  async (t) => {
    const f = fixture(t);
    f.write('stubborn', '');
    const { api } = await f.bridge();
    const { id } = await (await api('record/scoped/start', {})).json();
    await until(() => existsSync(f.path('encoder-pid')));
    const pid = Number(readFileSync(f.path('encoder-pid')));
    const stops = Promise.all([
      api(`record/${id}/stop`, {}),
      api(`record/${id}/stop`, {}),
    ]);
    assert.equal((await api('clip', { seconds: 1 })).status, 409);
    const [a, b] = await Promise.all(
      (await stops).map(async (response) => {
        assert.equal(response.status, 200);
        return response.json();
      }),
    );
    assert.deepEqual(a, b);
    assert.equal(a.id, id);
    assert.equal(a.status, 'failed');
    assert.match(a.error, /deadline/);
    await until(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch (e) {
        return e.code === 'ESRCH';
      }
    });
    assert.deepEqual(readdirSync(f.path('captures')).sort(), [
      '.ghostjack-lock',
      '.ghostjack-validated',
    ]);
    rmSync(f.path('stubborn'));
    assert.equal((await api('clip', { seconds: 1 })).status, 200);
  },
);

test('Q937/Q1106 the guide documents page and API answers', () => {
  const guide = read('docs/agent-api.md').replace(/\s+/g, ' ');
  assert.match(guide, /choice button/i);
  assert.match(guide, /Another answer.*?Send or press Enter/i);
  assert.match(guide, /GET \/api\/ask\/pending/);
  assert.match(guide, /POST \/api\/ask\/<id>\/answer/);
  assert.match(guide, /"choice":"other","text":/);
});

for (const mode of ['missing executable', 'nonzero exit']) {
  test(
    'Q938 snapshot conversion returns a JSON error for ' + mode,
    async (t) => {
      const f = fixture(t);
      f.write('exit-code', '9');
      const { api } = await f.bridge(
        mode === 'missing executable' ? f.path('missing') : undefined,
      );
      const r = await api('snapshot.jpg?width=320');
      assert.equal(r.status, 502);
      assert.match(r.headers.get('content-type'), /application\/json/);
      assert.ok((await r.json()).error);
    },
  );
}

test('Q939 decoded WAV accepts exactly 30 seconds and rejects one additional sample', async (t) => {
  const f = fixture(t);
  const { decodeUpload } = await f.load('say.mjs', ffmpeg);
  for (const samples of [480000, 480001]) {
    const wav = f.path('input.wav');
    execFileSync(ffmpeg, [
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=16000:cl=mono',
      '-af',
      `atrim=end_sample=${samples}`,
      '-metadata',
      'comment=extra RIFF metadata',
      wav,
    ]);
    const input = readFileSync(wav);
    assert.ok(input.length > samples * 2 + 44);
    if (samples === 480000) {
      const decoded = await decodeUpload(input);
      assert.equal(decoded.seconds, 30);
      rmSync(decoded.file);
    } else
      await assert.rejects(decodeUpload(input), {
        code: 400,
        message: 'audio is 30 seconds at most',
      });
  }
});

test('Q1175 a 29.9 s and an exactly 30.0 s tone pass; one more sample is refused', async (t) => {
  const f = fixture(t);
  const { decodeUpload } = await f.load('say.mjs', ffmpeg);
  const tone = (samples) => {
    const wav = f.path(`tone-${samples}.wav`);
    execFileSync(ffmpeg, [
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'sine=f=440:r=16000',
      '-af',
      `atrim=end_sample=${samples}`,
      '-ac',
      '1',
      '-metadata',
      'title=extra chunk',
      wav,
    ]);
    return readFileSync(wav);
  };
  for (const [samples, seconds] of [
    [478400, 29.9],
    [480000, 30],
  ]) {
    const decoded = await decodeUpload(tone(samples));
    assert.equal(decoded.seconds, seconds);
    rmSync(decoded.file);
  }
  await assert.rejects(decodeUpload(tone(480001)), {
    code: 400,
    message: 'audio is 30 seconds at most',
  });
});

test('GJR-07 a failed decode refunds only its own speaker slot', async (t) => {
  const f = fixture(t);
  f.write('clock', '100000');
  f.write(
    'clock.cjs',
    "Date.now = () => Number(require('node:fs').readFileSync(__dirname + '/clock', 'utf8'));",
  );
  f.write('hold-decode', '');
  writeFileSync(
    f.path('reject-audio'),
    `#!/bin/sh
for output do :; done
case "$output" in
  */play-*.wav)
    touch decoding
    while test -f hold-decode; do sleep 0.02; done ;;
esac
exit 1
`,
    { mode: 0o755 },
  );
  const { api } = await f.bridge(f.path('reject-audio'), {
    ...fakeSay(f, 0),
    NODE_OPTIONS: `--require "${f.path('clock.cjs')}"`,
  });
  const say = () => api('say', { text: 'Test.' });
  const upload = api('play', 'invalid clip', undefined, {
    'Content-Type': 'audio/wav',
  });
  try {
    await until(() => existsSync(f.path('decoding')));
    f.write('clock', '110000');
    for (let i = 0; i < 9; i++) assert.equal((await say()).status, 202);
    assert.equal((await say()).status, 429);
  } finally {
    rmSync(f.path('hold-decode'));
  }
  assert.equal((await upload).status, 400);
  assert.equal((await say()).status, 202);
  // Only the upload's original reservation is now older than one minute.
  f.write('clock', '160001');
  assert.equal((await say()).status, 429);
});

test('Q1176 rejected voices do not use the shared speaking allowance', async (t) => {
  const { api } = await fixture(t).bridge();
  for (let i = 0; i < 10; i++) {
    const r = await api('say', { text: 'hello', voice: 'No Such Voice' });
    assert.equal(r.status, 400);
    assert.equal((await r.json()).error, 'unknown voice');
  }
  for (let i = 0; i < 10; i++) {
    const r = await api('ask', {
      question: 'Tea?',
      choices: ['Yes', 'No'],
      voice: 'No Such Voice',
    });
    assert.equal(r.status, 400);
  }
  const r = await api('ask', { question: 'Tea?', choices: ['Yes', 'No'] });
  assert.equal(r.status, 202, await r.text());
});

for (const stage of ['snapshot', 'thumbnail']) {
  test('Q940 settling deadline bounds the ' + stage, async (t) => {
    const f = fixture(t);
    f.write(stage === 'snapshot' ? 'snapshot-delay' : 'stall', '1200');
    const { waitSettled, children } = await f.load('media.mjs');
    const started = Date.now();
    assert.equal(await waitSettled(100, { startMs: 0, pollMs: 0 }), false);
    assert.ok(Date.now() - started < 600, stage + ' exceeded the deadline');
    assert.ok(existsSync(f.path('snapshot-request')));
    if (stage === 'thumbnail') {
      const pid = Number(readFileSync(f.path('thumb-pid')));
      await until(() => children.size === 0);
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    } else {
      await sleep(1250);
      assert.equal(existsSync(f.path('snapshot-complete')), false);
    }
  });
}

test('Q1330 disconnected HTTP snapshots release queued and active camera reads', async (t) => {
  const f = fixture(t);
  let closed = false;
  const profiles = [];
  const jpg = Buffer.alloc(1200, 1);
  const camera = createHttpServer((req, res) => {
    if (req.url === '/') {
      res.setHeader('Content-Type', 'text/html');
      return res.end(`<!doctype html>
        <input id="signin_name"><button id="signin_show_pw"></button>
        <input id="signin_pw"><button id="sign_in"></button>
        <script>
          window.g_ref = { server_device: location.host };
          window.acs = {
            ctrl: () => ({ sid: 'fixture' }), create_nid: () => 'fixture',
            send_msg: (_, { token }, reply) => reply(null, { token }),
          };
        </script>`);
    }
    if (!req.url.startsWith('/ccm/')) return res.writeHead(404).end();
    profiles.push(
      new URL(req.url, 'http://fixture').searchParams.get('dtoken'),
    );
    res.writeHead(200, {
      'Content-Type': 'image/jpeg',
      'Content-Length': jpg.length,
    });
    if (profiles.length === 1) {
      res.once('close', () => {
        closed = true;
      });
      res.write(jpg.subarray(0, 16)); // Hold the real Playwright body read.
    } else res.end(jpg);
  });
  camera.listen(0, '127.0.0.1');
  await once(camera, 'listening');
  t.after(() => {
    camera.closeAllConnections();
    return new Promise((resolve) => camera.close(resolve));
  });
  const { api } = await f.bridge(undefined, {
    GJ_FAKE_CAMERA: new URL('./fixtures/snapshot-camera.mjs', import.meta.url)
      .href,
    GJ_TEST_CHROMIUM: chromium.executablePath(),
    CAMERA_IP: '127.0.0.1:' + camera.address().port,
  });
  const active = new AbortController();
  const read = api('snapshot.jpg', null, active.signal);
  // Cold sign-in includes two 1.5 s waits before the first download.
  await Promise.race([
    until(() => profiles.length === 1, 15_000),
    read.then((res) => assert.fail('early snapshot response: ' + res.status)),
  ]);
  const queued = new AbortController();
  const waiter = api('snapshot.jpg?profile=p1', null, queued.signal);
  const info = async () => (await api('info')).json();
  await until(async () => (await info()).entered === 2);
  queued.abort();
  await assert.rejects(waiter, { name: 'AbortError' });
  await until(async () => (await info()).canceled === 1);
  assert.equal(closed, false, 'canceling a waiter left the active read alone');

  const replacement = api('snapshot.jpg', null, AbortSignal.timeout(12_000));
  await until(async () => (await info()).entered === 3);
  active.abort();
  await assert.rejects(read, { name: 'AbortError' });
  await until(() => closed);
  const response = await replacement;
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), jpg);
  assert.deepEqual(profiles, ['p0', 'p0']);
});

test('Q1521 a departed goto gives up its active preview read to the next snapshot', async (t) => {
  const f = fixture(t);
  let closed = false;
  const profiles = [];
  const jpg = Buffer.alloc(1200, 1);
  const camera = createHttpServer((req, res) => {
    if (req.url === '/') {
      res.setHeader('Content-Type', 'text/html');
      return res.end(`<!doctype html>
        <input id="signin_name"><button id="signin_show_pw"></button>
        <input id="signin_pw"><button id="sign_in"></button>
        <script>
          window.g_ref = { server_device: location.host };
          window.acs = {
            ctrl: () => ({ sid: 'fixture' }), create_nid: () => 'fixture',
            send_msg: (_, { token }, reply) => reply(null, { token }),
          };
        </script>`);
    }
    if (!req.url.startsWith('/ccm/')) return res.writeHead(404).end();
    profiles.push(
      new URL(req.url, 'http://fixture').searchParams.get('dtoken'),
    );
    res.writeHead(200, {
      'Content-Type': 'image/jpeg',
      'Content-Length': jpg.length,
    });
    if (profiles.length === 1) {
      res.once('close', () => {
        closed = true;
      });
      res.write(jpg.subarray(0, 16)); // Hold the p1 body; the test never ends it.
    } else res.end(jpg);
  });
  camera.listen(0, '127.0.0.1');
  await once(camera, 'listening');
  t.after(() => {
    camera.closeAllConnections();
    return new Promise((resolve) => camera.close(resolve));
  });
  const { api } = await f.bridge(undefined, {
    GJ_FAKE_CAMERA: new URL('./fixtures/snapshot-camera.mjs', import.meta.url)
      .href,
    GJ_TEST_CHROMIUM: chromium.executablePath(),
    CAMERA_IP: '127.0.0.1:' + camera.address().port,
  });
  const client = new AbortController();
  // A 14.5 s estimate: its preview deadline is far beyond this test's limits.
  const trip = api('goto', { pan: 200, tilt: 0 }, client.signal).catch(
    (e) => e,
  );
  await Promise.race([
    until(() => profiles.length === 1, 15_000),
    trip.then((r) => assert.fail('early goto result: ' + (r.status ?? r))),
  ]);
  assert.deepEqual(profiles, ['p1']);
  client.abort();
  assert.equal((await trip).name, 'AbortError');
  // No one ends the held body: only the departed caller's cancellation can.
  const replacement = api('snapshot.jpg', null, AbortSignal.timeout(12_000));
  await until(() => closed, 3000);
  const response = await replacement;
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), jpg);
  assert.deepEqual(profiles, ['p1', 'p0']);
});

test('Q940 expired camera reads skip sign-in in the shared queue', async (t) => {
  const security = t.mock.method(childProcess, 'execFile', () => {
    throw new Error('unexpected sign-in');
  });
  syncBuiltinESMExports();
  try {
    const { snapshot } = await import('../src/camera.mjs');
    const signal = AbortSignal.abort(new Error('expired'));
    await assert.rejects(snapshot('p1', { signal }), signal.reason);
    assert.equal(security.mock.callCount(), 0);
  } finally {
    security.mock.restore();
    syncBuiltinESMExports();
  }
});

test('Q940 an outstanding camera read cannot accumulate work after timeout', async (t) => {
  const f = fixture(t);
  f.write('ignore-abort', '');
  f.write('snapshot-delay', '700');
  f.write('stall', '');
  const { waitSettled } = await f.load('media.mjs');
  for (let i = 0; i < 3; i++)
    assert.equal(await waitSettled(80, { startMs: 0, pollMs: 10 }), false);
  assert.equal(statSync(f.path('snapshot-request')).size, 1);
  await until(() => existsSync(f.path('snapshot-complete')));
  assert.equal(existsSync(f.path('thumb-pid')), false);
});

test('Q941 NOTICE identifies the optional Whisper runtime and model provenance', () => {
  const notice = read('NOTICE.md');
  for (const dependency of [
    'whisper-cli',
    'whisper.cpp',
    'ggml-large-v3.bin',
    'openai/whisper',
  ])
    assert.ok(notice.includes(dependency), dependency);
});

for (const signal of ['SIGTERM', 'SIGKILL']) {
  test(`Q1163 ${signal} during transcription leaves no audio after restart`, async (t) => {
    const f = fixture(t);
    f.write(
      'src/say.mjs',
      `
      export const capLevel = () => 0.01;
      export const chimeFor = () => 0.01;
      export const say = () => ({ id: 'synthetic' });
      export const sayStatus = () => ({ status: 'done' });
    `,
    );
    f.write('model.bin', 'synthetic');
    execFileSync(ffmpeg, [
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'sine=f=440:d=1',
      '-ar',
      '16000',
      '-ac',
      '1',
      f.path('stream.wav'),
    ]);
    writeFileSync(
      f.path('whisper'),
      `#!/bin/sh
cd "$(dirname "$0")" || exit 1
echo $$ > transcribing
exec sleep 60
`,
      { mode: 0o755 },
    );
    const { api, stop } = await f.bridge(ffmpeg, {
      GJ_WHISPER: f.path('whisper'),
      GJ_WHISPER_MODEL: f.path('model.bin'),
    });
    const response = await api('ask', {
      question: 'Ready?',
      choices: ['Yes', 'No'],
      listen: 1,
    });
    assert.equal(response.status, 202);
    const { id } = await response.json();
    await until(() => existsSync(f.path('transcribing')));
    const transcriber = Number(readFileSync(f.path('transcribing')));
    t.after(() => {
      try {
        process.kill(transcriber, 'SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    });
    const files = readdirSync(f.path('captures/agent-media'));
    assert.equal(files.length, 1);
    const wav = f.path('captures/agent-media/' + files[0]);
    assert.ok(statSync(wav).size > 32000);
    assert.equal(readFileSync(wav).toString('ascii', 8, 12), 'WAVE');
    // Simulate unrelated owner media next to the bridge-owned directory.
    f.write('captures/owner-note.wav', 'keep');
    await stop(signal);
    assert.equal(existsSync(wav), signal === 'SIGKILL');
    const restarted = await f.bridge();
    assert.equal((await restarted.api(`ask/${id}`)).status, 404);
    assert.equal(existsSync(f.path('captures/agent-media')), false);
    assert.equal(
      readFileSync(f.path('captures/owner-note.wav'), 'utf8'),
      'keep',
    );
  });
}

test('Q1165 adjacent one-unit goto dispatches remain at least one second apart', async (t) => {
  const f = fixture(t);
  const { api } = await f.bridge();
  const started = performance.now();
  const first = await api('goto', { pan: 1, tilt: 0 });
  await first.arrayBuffer();
  assert.equal(first.status, 200);
  await sleep(Math.max(0, 792 - (performance.now() - started)));
  assert.ok(
    performance.now() - started < 1000,
    'second request precedes cooldown',
  );
  assert.equal((await api('goto', { pan: 2, tilt: 0 })).status, 429);
  assert.equal(statSync(f.path('move-request')).size, 1);
  await sleep(350);
  assert.equal((await api('goto', { pan: 2, tilt: 0 })).status, 200);
  assert.equal(statSync(f.path('move-request')).size, 2);
});

test('Q1166 a two-color crop succeeds, and transform failures never return a frame', async (t) => {
  const f = fixture(t);
  execFileSync(ffmpeg, [
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=c=red:s=128x64,drawbox=x=64:y=0:w=64:h=64:color=blue:t=fill',
    '-frames:v',
    '1',
    '-threads',
    '1',
    f.path('still.jpg'),
  ]);
  const original = readFileSync(f.path('still.jpg'));
  const { api, stop } = await f.bridge(ffmpeg);
  for (const [route, body] of [
    ['snapshot.jpg?crop=0.5,0,0.5,1&width=64', undefined],
    ['goto', { pan: 0, tilt: 0, crop: [0.5, 0, 0.5, 1], width: 64 }],
  ]) {
    const response = await api(route, body);
    assert.equal(response.status, 200);
    const cropped = Buffer.from(await response.arrayBuffer());
    assert.notDeepEqual(cropped, original);
    f.write('cropped.jpg', cropped);
    const rgb = execFileSync(ffmpeg, [
      '-loglevel',
      'error',
      '-i',
      f.path('cropped.jpg'),
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgb24',
      '-threads',
      '1',
      'pipe:1',
    ]);
    assert.equal(rgb.length, 64 * 64 * 3);
    for (let i = 0; i < rgb.length; i += 3)
      assert.ok(
        rgb[i + 2] > 200 && rgb[i] < 30,
        'crop contains only the blue right half',
      );
  }
  await stop();
  for (const mode of ['nonzero', 'empty', 'missing']) {
    let encoder = f.path('missing');
    if (mode !== 'missing') {
      encoder = f.path('bad-encoder');
      writeFileSync(
        encoder,
        `#!/bin/sh
cat >/dev/null
${mode === 'nonzero' ? "printf 'partial'; exit 9" : 'exit 0'}
`,
        { mode: 0o755 },
      );
    }
    const failing = await f.bridge(encoder);
    for (const [route, body] of [
      ['snapshot.jpg?crop=0.5,0,0.5,1&width=64', undefined],
      ['snapshot.jpg?width=64', undefined],
      ['goto', { pan: 0, tilt: 0, crop: [0.5, 0, 0.5, 1], width: 64 }],
    ]) {
      const response = await failing.api(route, body);
      assert.equal(response.status, 502, mode + ' ' + route);
      assert.match(response.headers.get('content-type'), /application\/json/);
      assert.ok((await response.json()).error);
    }
    await failing.stop();
  }
});
// A stand-in for macOS `say`: waits for say-delay milliseconds, then writes
// its output file. Returns bridge environment overrides that put it on PATH.
function fakeSay(f, ms) {
  mkdirSync(f.path('bin'));
  f.write('say-delay', String(ms / 1000));
  writeFileSync(
    f.path('bin/say'),
    `#!/bin/sh
cd "$(dirname "$0")/.." || exit 1
cat >/dev/null
while test "$#" -gt 0; do
  if test "$1" = -o; then output=$2; fi
  shift
done
echo $$ >> say-pids
sleep "$(cat say-delay)"
head -c 2048 /dev/zero > "$output"
`,
    { mode: 0o755 },
  );
  return { PATH: `${f.path('bin')}:${process.env.PATH}`, GJ_SAY_PACE: 'fast' };
}

const count = (f, name) =>
  existsSync(f.path(name)) ? statSync(f.path(name)).size : 0;

test('Q1167 page recording and listening share one capture slot in either order', async (t) => {
  const f = fixture(t);
  f.write('stream-delay', '650');
  const { api } = await f.bridge();
  // Page first: listen arrives while the recording awaits its address.
  const page = api('record/scoped/start', {});
  await until(() => count(f, 'stream-request') === 1);
  assert.equal((await api('listen', { seconds: 1 })).status, 409);
  const started = await page;
  assert.equal(started.status, 202);
  const { id } = await started.json();
  assert.equal(count(f, 'stream-request'), 1);
  assert.equal((await api(`record/${id}/stop`, {})).status, 200);
  // Listen first: the page start arrives while listen awaits its address.
  const listen = api('listen', { seconds: 1 });
  await until(() => count(f, 'stream-request') === 2);
  assert.equal((await api('record/scoped/start', {})).status, 409);
  const heard = await listen;
  assert.equal(heard.status, 200);
  assert.ok((await heard.arrayBuffer()).byteLength > 0);
  assert.equal(count(f, 'stream-request'), 2);
  // Both orders released the slot.
  assert.equal((await api('listen', { seconds: 1 })).status, 200);
});

test('Q1171 a capture directory error does not wedge later captures', async (t) => {
  const f = fixture(t);
  const { api } = await f.bridge();
  rmSync(f.path('captures'), { recursive: true });
  f.write('captures', 'not a directory');
  assert.equal((await api('listen', { seconds: 1 })).status, 502);
  assert.equal((await api('record/scoped/start', {})).status, 502);
  rmSync(f.path('captures'));
  mkdirSync(f.path('captures'));
  assert.equal((await api('listen', { seconds: 1 })).status, 200);
  const started = await api('record/scoped/start', {});
  assert.equal(started.status, 202);
  const { id } = await started.json();
  assert.equal((await api(`record/${id}/stop`, {})).status, 200);
  assert.equal((await api('clip', { seconds: 1 })).status, 200);
});

const QUESTION = { question: 'Kettle off?', choices: ['Yes', 'No'], listen: 1 };
test('Q1169 an ask answered during synthesis never requests the talk address', async (t) => {
  const f = fixture(t);
  const { api } = await f.bridge(undefined, fakeSay(f, 1500));
  const { id } = await (await api('ask', QUESTION)).json();
  await until(() => count(f, 'say-pids') > 0);
  const answered = await api(`ask/${id}/answer`, { choice: 'b' });
  assert.equal(answered.status, 200);
  assert.equal((await answered.json()).source, 'button');
  const conflict = await api(`ask/${id}/answer`, { choice: 'a' });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).status, 'answered');
  await sleep(2500); // past the synthesis delay
  assert.equal(count(f, 'talk-request'), 0);
  assert.equal(existsSync(f.path('talk-out.flv')), false);
  // The canceled job freed the queue: an unanswered ask still speaks.
  const next = await (await api('ask', QUESTION)).json();
  await until(() => count(f, 'talk-request') === 1);
  await until(async () => {
    const a = await (await api(`ask/${next.id}`)).json();
    return a.status === 'timeout';
  });
  const timedOut = await api(`ask/${next.id}/answer`, { choice: 'a' });
  assert.equal(timedOut.status, 409);
  assert.equal((await timedOut.json()).status, 'timeout');
  assert.deepEqual(
    readdirSync(f.path('captures')).filter((n) => n.startsWith('say-')),
    [],
  );
});

test('Q1169 an ask answered while queued behind another line is not spoken', async (t) => {
  const f = fixture(t);
  const { api } = await f.bridge(undefined, fakeSay(f, 1000));
  assert.equal((await api('say', { text: 'First line.' })).status, 202);
  await until(() => count(f, 'say-pids') > 0);
  const { id } = await (await api('ask', QUESTION)).json();
  assert.equal((await api(`ask/${id}/answer`, { choice: 'a' })).status, 200);
  await until(() => count(f, 'talk-request') === 1);
  await sleep(1500); // the queued question would have been synthesized by now
  assert.equal(count(f, 'talk-request'), 1);
  assert.equal(
    readFileSync(f.path('say-pids'), 'utf8').trim().split('\n').length,
    1,
  );
});

test('Q1170 letter aliases need a standalone answer; exact choice text always wins', async (t) => {
  const { mapAnswer } = await fixture(t).load('ask.mjs');
  assert.equal(mapAnswer('a different option', ['Yes', 'No'], true), 'other');
  assert.equal(mapAnswer('I see', ['Yes', 'No', 'Later'], false), null);
  assert.equal(mapAnswer('7', ['7', '8'], true), 'a');
  assert.equal(mapAnswer('8', ['7', '8'], true), 'b');
  // Still accepted: a bare letter word, an explicit phrase, and choice text.
  assert.equal(mapAnswer('Bee!', ['Yes', 'No'], true), 'b');
  assert.equal(mapAnswer('option B', ['Yes', 'No'], true), 'b');
  assert.equal(mapAnswer('say see', ['Yes', 'No', 'Later'], true), 'c');
  assert.equal(mapAnswer('yes please', ['Yes', 'No'], true), 'a');
});

test('Q1172 invalid goto coordinates leave aim and movement untouched', async (t) => {
  const f = fixture(t);
  const { api } = await f.bridge();
  assert.equal((await api('aim', { pan: 2, tilt: 1 })).status, 200);
  const before = await (await api('aim')).json();
  for (const body of [
    { pan: null, tilt: '' },
    { pan: 2, tilt: null },
    { pan: ' ', tilt: 1 },
    { pan: 2, tilt: false },
    { pan: [], tilt: 1 },
    { pan: 2, tilt: '0' },
    { pan: 2 },
    '{"pan":1e400,"tilt":1}',
  ]) {
    const response = await api('goto', body);
    assert.deepEqual([response.status, count(f, 'move-request')], [400, 0]);
  }
  assert.deepEqual(await (await api('aim')).json(), before);
  assert.equal((await api('goto', { pan: 0, tilt: 0 })).status, 200);
  assert.equal(count(f, 'move-request'), 1);
});

test('Q1173 goto abandons a late thumbnail and takes the final main-stream snapshot', async (t) => {
  const f = fixture(t);
  f.write('snapshot-delay', '1600');
  f.write('full-snapshot-delay', '700');
  const { api } = await f.bridge();
  const pending = api('goto', { pan: 2, tilt: 0 });
  await until(() => count(f, 'snapshot-request') === 1);
  const started = performance.now();
  await until(() => count(f, 'full-snapshot-request') === 1);
  const thumbnailWait = performance.now() - started;
  const response = await pending;
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-gj-settled'), '0');
  assert.ok((await response.arrayBuffer()).byteLength > 0);
  assert.ok(thumbnailWait < 900, 'late thumbnail blocked the main snapshot');
  assert.equal(count(f, 'snapshot-complete'), 0);
});

for (const stage of ['camera reply', 'download']) {
  test(
    'Q1173 the shared camera queue releases a late thumbnail ' + stage,
    async (t) => {
      const f = fixture(t);
      // Exercise the real serialized camera adapter with a synthetic page and keychain.
      const adapter = new URL('src/camera.mjs', root);
      f.write(
        'camera.mjs',
        `export { snapshot } from ${JSON.stringify(adapter.href)};`,
      );
      const profiles = [];
      const jpeg = Buffer.alloc(1200);
      const page = {
        goto() {},
        waitForTimeout() {},
        isEnabled() {},
        click() {},
        fill() {},
        waitForFunction() {},
        evaluate(fn, arg) {
          return runInNewContext('(' + fn + ')(arg)', {
            arg,
            g_ref: { server_device: 'synthetic' },
            setTimeout: (cb, ms) => setTimeout(cb, ms).unref(),
            clearTimeout,
            acs: {
              ctrl() {},
              create_nid() {},
              send_msg(name, { token }, reply) {
                profiles.push(token);
                const ms =
                  token === 'p1' && stage === 'camera reply' ? 1600 : 0;
                setTimeout(() => reply(null, { token }), ms).unref();
              },
            },
          });
        },
        request: {
          async get(url, { timeout = 30000 } = {}) {
            if (url.endsWith('=p1') && stage === 'download') {
              await sleep(Math.min(timeout, 1600));
              if (timeout < 1600) throw new Error('picture download timed out');
            }
            return { status: () => 200, body: () => jpeg };
          },
        },
      };
      const keychain = t.mock.method(
        childProcess,
        'execFile',
        (_cmd, _args, _options, done) => done(null, '"acct"<blob>="fixture"'),
      );
      syncBuiltinESMExports();
      t.mock.method(chromium, 'launch', async () => ({
        newPage: () => page,
        close() {},
      }));
      const camera = await import(adapter);
      try {
        await camera.snapshot('p0'); // the session is signed in before a goto settles
        const { waitSettled } = await f.load('media.mjs');
        const started = performance.now();
        assert.equal(await waitSettled(640), false);
        assert.deepEqual(await camera.snapshot('p0'), jpeg);
        assert.deepEqual(profiles, ['p0', 'p1', 'p0']);
        assert.ok(
          performance.now() - started < 1300,
          stage + ' blocked the final snapshot',
        );
      } finally {
        await camera.shutdown();
        keychain.mock.restore();
        syncBuiltinESMExports();
      }
    },
  );
}

test('Q1174 early video EOF returns a clear error and releases the capture', async (t) => {
  const f = fixture(t);
  execFileSync(ffmpeg, [
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=s=128x64:r=10:d=3',
    '-c:v',
    'libx264',
    '-threads',
    '1',
    f.path('stream.mp4'),
  ]);
  const { api } = await f.bridge(ffmpeg);
  const short = await api('clip', { seconds: 8 });
  assert.equal(short.status, 502);
  assert.match((await short.json()).error, /3\.0.*8/);
  assert.deepEqual(readdirSync(f.path('captures/agent-media')), []);
  for (const seconds of [3, 3.2]) {
    const complete = await api('clip', { seconds, width: 1920 });
    assert.equal(complete.status, 200);
    assert.equal(complete.headers.get('content-type'), 'video/mp4');
    assert.ok((await complete.arrayBuffer()).byteLength > 500);
  }
});

// Stop can close the live response before the camera answers with the stream
// address, or after the worker has started. Either way, no worker may outlive it.
for (const order of ['before', 'after'])
  test(`Q1236 Stop ${order} the stream address leaves no stream worker`, async (t) => {
    const f = fixture(t);
    // The worker double records its process and runs until it is killed.
    f.write(
      'stream-ffmpeg',
      '#!/bin/sh\necho $$ >> "$(dirname "$0")/stream-pids"\nexec sleep 30\n',
    );
    chmodSync(f.path('stream-ffmpeg'), 0o755);
    // Logs the bridge's own response-close event for the live stream.
    f.write(
      'close-log.cjs',
      `const http = require('node:http');
const emit = http.ServerResponse.prototype.emit;
http.ServerResponse.prototype.emit = function (event, ...rest) {
  if (event === 'close' && this.req?.url?.startsWith('/api/stream'))
    require('node:fs').appendFileSync(__dirname + '/stream-closed', '1');
  return emit.call(this, event, ...rest);
};
`,
    );
    const pids = () =>
      existsSync(f.path('stream-pids'))
        ? readFileSync(f.path('stream-pids'), 'utf8').trim().split('\n')
        : [];
    const alive = (pid) => {
      try {
        process.kill(Number(pid), 0);
        return true;
      } catch {
        return false;
      }
    };
    if (order === 'before') f.write('stream-gate', '');
    const { api } = await f.bridge(f.path('stream-ffmpeg'), {
      NODE_OPTIONS: `--require ${f.path('close-log.cjs')}`,
    });
    const stop = new AbortController();
    const live = api('stream', undefined, stop.signal).catch(() => null);
    if (order === 'before') {
      await until(() => existsSync(f.path('stream-request')));
      stop.abort();
      await until(() => existsSync(f.path('stream-closed')));
      rmSync(f.path('stream-gate'));
      await until(() => existsSync(f.path('stream-answer')));
      // Give a wrongly started worker time to record itself.
      await sleep(500);
      assert.deepEqual(pids(), []);
    } else {
      await until(() => pids().length === 1);
      stop.abort();
      await until(() => existsSync(f.path('stream-closed')));
      await until(() => !alive(pids()[0]));
    }
    await live;
    assert.equal(pids().filter(alive).length, 0);
    // The bridge still answers after Stop.
    assert.equal((await api('aim')).status, 200);
  });

test('Q1244 missing ffmpeg returns 503 and leaves the bridge serving aim', async (t) => {
  const f = fixture(t);
  const { api } = await f.bridge(f.path('no-such-ffmpeg'));
  const stream = await api('stream');
  assert.equal(stream.status, 503);
  assert.deepEqual(await stream.json(), { error: 'stream unavailable' });
  assert.equal((await api('aim')).status, 200);
});
