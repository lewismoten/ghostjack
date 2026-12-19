// Q861: a saved-shots file that exists but cannot be read at startup must not
// be served as an empty list or be replaced by a write, and must recover once
// it can be read. Synthetic data in a throwaway home folder; no camera.
// Run: node tools/shots-startup-test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const home = mkdtempSync(join(tmpdir(), 'gj-shots-'));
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
const bridge = spawn(
  process.execPath,
  [fileURLToPath(new URL('../src/server.mjs', import.meta.url))],
  {
    env: { ...process.env, HOME: home, PORT: String(port), HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'inherit'],
  },
);
const call = (path, options = {}) =>
  fetch(`http://127.0.0.1:${port}${path}`, {
    ...options,
    headers: { Authorization: `Bearer ${TOKEN}`, ...options.headers },
  });
let failed = false;
try {
  for (let i = 0; ; i++) {
    try {
      await call('/api/hello');
      break;
    } catch (e) {
      if (i > 100) throw e;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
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
  bridge.kill('SIGKILL');
  try {
    chmodSync(file, 0o600);
  } catch {
    /* already gone */
  }
  rmSync(home, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
