// A failed browser case must still stop its fixture bridge and let the test
// process exit by itself (Q1565). This runs the Q1544 camera-dispatch case
// with its peer nudge left unsent, so the bridge never reports a dispatch.
// Run: node --test tools/dispatch-timeout-exit-test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const suite = fileURLToPath(new URL('sphere-reload-test.mjs', import.meta.url));
// Well past the case's own 20-second deadline and its browser startup.
const LIMIT_MS = 60000;

test('Q1565 a dispatch that never happens fails the case and exits cleanly', async (t) => {
  // The fixture bridge makes its home in TMPDIR, so a private one shows
  // whether that home was removed.
  const temp = mkdtempSync(join(tmpdir(), 'gj-q1565-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const child = spawn(process.execPath, [suite], {
    env: {
      ...process.env,
      TMPDIR: temp,
      GJ_ONLY: 'Q1544: a peer nudge during camera dispatch',
      GJ_FAULT: 'Q1565-unsent-nudge',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  let killed = false;
  const timer = setTimeout(() => {
    killed = true;
    child.kill('SIGKILL');
  }, LIMIT_MS);
  const [code, signal] = await new Promise((resolve) =>
    child.on('close', (...result) => resolve(result)),
  );
  clearTimeout(timer);
  assert.equal(killed, false, `still running after ${LIMIT_MS} ms:\n${output}`);
  assert.deepEqual([code, signal], [1, null], output);
  assert.match(output, /Passed 0, failed 1\./);
  assert.match(output, /FAIL Q1544: a peer nudge during camera dispatch/);
  assert.deepEqual(
    readdirSync(temp).filter((name) => name.startsWith('ghostjack-shots-')),
    [],
  );
});
