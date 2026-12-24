// A missing fixture request must fail the selected case and let its bridge
// and browser runner exit. Run: node --test tools/dispatch-timeout-exit-test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const suite = fileURLToPath(new URL('sphere-reload-test.mjs', import.meta.url));
async function checkCaseExit(t, { name, fault, failure, limitMs }) {
  // The fixture bridge makes its home in TMPDIR, so a private one shows
  // whether that home was removed.
  const temp = mkdtempSync(join(tmpdir(), 'gj-case-exit-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const child = spawn(process.execPath, [suite], {
    env: {
      ...process.env,
      TMPDIR: temp,
      GJ_ONLY: name,
      GJ_FAULT: fault,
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
  }, limitMs);
  const [code, signal] = await new Promise((resolve) =>
    child.on('close', (...result) => resolve(result)),
  );
  clearTimeout(timer);
  assert.equal(killed, false, `still running after ${limitMs} ms:\n${output}`);
  assert.deepEqual([code, signal], [1, null], output);
  assert.match(output, /Passed 0, failed 1\./);
  assert.match(output, failure);
  assert.deepEqual(
    readdirSync(temp).filter((name) => name.startsWith('ghostjack-shots-')),
    [],
  );
}

test('Q1565 a dispatch that never happens fails the case and exits cleanly', async (t) => {
  await checkCaseExit(t, {
    name: 'Q1544: a peer nudge during camera dispatch',
    fault: 'Q1565-unsent-nudge',
    failure: /FAIL Q1544: a peer nudge during camera dispatch/,
    limitMs: 60000,
  });
});

test('Q1574 a missing slot POST exits within the queued SET case timeout', async (t) => {
  await checkCaseExit(t, {
    name: 'Q1562: a queued SET',
    fault: 'Q1574-missing-slot-post',
    failure: /FAIL Q1562: a queued SET[^\n]+: slot 1 POST did not arrive/,
    limitMs: 30000,
  });
});
