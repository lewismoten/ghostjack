// Q861: a saved-shots file that exists but cannot be read at startup must not
// be served as an empty list or be replaced by a write, and must recover once
// it can be read. The whole bridge and its captures live in a throwaway tree;
// the camera is a stand-in, so startup cannot touch the checkout or camera.
// Run: node tools/shots-startup-test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'gj-shots-'));
const root = join(home, 'bridge');
for (const name of ['src', 'web'])
  cpSync(new URL(`../${name}`, import.meta.url), join(root, name), {
    recursive: true,
  });
const captures = join(root, 'captures');
mkdirSync(captures);
// Model a previous owner before seeding its abandoned recording for recovery.
execFileSync(
  process.execPath,
  [
    '--input-type=module',
    '-e',
    "import { ownCaptureRoot } from './src/capture-paths.mjs'; const release = await ownCaptureRoot(); release();",
  ],
  {
    cwd: root,
    env: {
      ...process.env,
      TMPDIR: home,
      GJ_LOCK_PARENT: home,
      GJ_CAPTURE_DIR: captures,
    },
  },
);
const swept = join(captures, 'rec-112233445566.mp4');
writeFileSync(swept, 'synthetic startup recording');
const fake = join(root, 'camera.mjs');
writeFileSync(fake, 'export async function shutdown() {}\n');
const dir = join(home, '.config', 'ghostjack');
const file = join(dir, 'shots.json');
const TOKEN = 'test-token';
mkdirSync(dir, { recursive: true, mode: 0o700 });
writeFileSync(join(dir, 'token'), TOKEN + '\n', { mode: 0o600 });
const owner = [{ name: 'Owner view', pan: 5, tilt: 2, crop: null }];
writeFileSync(file, JSON.stringify(owner), { mode: 0o600 });
chmodSync(file, 0o000);

const port = await new Promise((resolve) => {
  const probe = createServer().listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});
const bridge = spawn(process.execPath, [join(root, 'src', 'server.mjs')], {
  cwd: root,
  env: {
    ...process.env,
    HOME: home,
    TMPDIR: home,
    GJ_LOCK_PARENT: home,
    PORT: String(port),
    HOST: '127.0.0.1',
    GJ_FAKE_CAMERA: fake,
    GJ_CAPTURE_DIR: captures,
  },
  stdio: ['ignore', 'pipe', 'inherit'],
});
const call = (path, options = {}) =>
  fetch(`http://127.0.0.1:${port}${path}`, {
    ...options,
    headers: { Authorization: `Bearer ${TOKEN}`, ...options.headers },
  });
let failed = false;
try {
  for (let i = 0; ; i++) {
    if (bridge.exitCode !== null || bridge.signalCode !== null)
      throw new Error('disposable bridge exited during startup');
    const hello = await call('/api/hello').catch(() => null);
    if (hello?.ok) break;
    if (i >= 100) throw new Error('disposable bridge readiness timed out');
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(!existsSync(swept), 'the disposable startup sweep must run');
  // unreadable: no 200 + [], and neither write is accepted. All three routes
  // report the same retryable status for the same read failure (Q1126).
  let r = await call('/api/shots');
  assert.equal(r.status, 503);
  const message = (await r.json()).error;
  r = await call('/api/shots', {
    method: 'POST',
    body: JSON.stringify([null, { name: 'New shot', pan: 1, tilt: 1 }]),
  });
  assert.equal(r.status, 503);
  assert.equal((await r.json()).error, message);
  r = await call('/api/shots/2?write=q1126', {
    method: 'POST',
    body: JSON.stringify({ name: 'New shot', pan: 1, tilt: 1 }),
  });
  assert.equal(r.status, 503, 'the slot route matches GET and whole-list POST');
  assert.equal((await r.json()).error, message);
  chmodSync(file, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), owner);
  // readable again: the saved list comes back and a write can go through
  r = await call('/api/shots');
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), owner);
  r = await call('/api/shots', {
    method: 'POST',
    body: JSON.stringify([owner[0], { name: 'New shot', pan: 1, tilt: 1 }]),
  });
  assert.equal(r.status, 200);
  assert.equal(JSON.parse(readFileSync(file, 'utf8'))[0].name, 'Owner view');
  console.log(
    'PASS Q861/Q1126: unreadable shots are not served or replaced (503 on all three routes), then recover',
  );
} catch (e) {
  failed = true;
  console.log(`FAIL Q861/Q1126: ${e.message}`);
} finally {
  if (bridge.exitCode === null && bridge.signalCode === null) {
    const exited = once(bridge, 'exit');
    bridge.kill('SIGKILL');
    await exited;
  }
  try {
    chmodSync(file, 0o600);
  } catch {
    /* already gone */
  }
  rmSync(home, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
