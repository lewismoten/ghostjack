// Run the real startup test from a synthetic checkout. Its recording-shaped
// neighbor must survive while the recording inside its bridge copy is swept.
// Run: node --test tools/shots-startup-isolation-test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test(
  'Q1119: startup test preserves recordings outside its disposable bridge',
  {
    timeout: 20000,
  },
  async (t) => {
    const checkout = await mkdtemp(join(tmpdir(), 'gj-startup-checkout-'));
    t.after(() => rm(checkout, { recursive: true, force: true }));
    for (const name of ['src', 'web', 'tools/shots-startup-test.mjs'])
      await cp(new URL('../' + name, import.meta.url), join(checkout, name), {
        recursive: true,
      });
    const captures = join(checkout, 'captures');
    await mkdir(captures);
    const sentinel = join(captures, 'rec-112233445566.mp4');
    await writeFile(sentinel, 'synthetic owner recording');
    await writeFile(join(captures, 'control.txt'), 'control');
    const child = spawn(
      process.execPath,
      [join(checkout, 'tools/shots-startup-test.mjs')],
      {
        cwd: checkout,
        env: { ...process.env, GJ_CAPTURE_DIR: captures },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    t.after(() => child.kill('SIGKILL'));
    let output = '';
    for (const stream of [child.stdout, child.stderr])
      stream.on('data', (data) => {
        output += data;
      });
    const [code, signal] = await once(child, 'exit');
    assert.deepEqual([code, signal], [0, null], output);
    assert.match(output, /PASS Q861/);
    assert.equal(await readFile(sentinel, 'utf8'), 'synthetic owner recording');
    assert.deepEqual((await readdir(captures)).sort(), [
      'control.txt',
      'rec-112233445566.mp4',
    ]);
  },
);
