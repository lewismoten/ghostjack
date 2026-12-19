// Run the full self-test in a synthetic checkout with owner-shaped neighbors.
// Run: FFMPEG=ffmpeg node --test tools/agent-api-isolation-test.mjs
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
  'Q1162 the full agent suite preserves all captures outside its temporary root',
  { timeout: 180000 },
  async (t) => {
    const checkout = await mkdtemp(join(tmpdir(), 'gj-agent-checkout-'));
    t.after(() => rm(checkout, { recursive: true, force: true }));
    for (const name of [
      'src',
      'web',
      'tools/fake-camera.mjs',
      'tools/agent-api-selftest.mjs',
    ])
      await cp(new URL('../' + name, import.meta.url), join(checkout, name), {
        recursive: true,
      });
    const captures = join(checkout, 'captures');
    await mkdir(captures);
    const markers = [
      'rec-001122334455.mp4',
      'play-unrelated-note.txt',
      'agent-001122334455.wav',
      'fake-owner-note.txt',
      'say-owner-note.txt',
    ];
    for (const name of markers)
      await writeFile(join(captures, name), 'synthetic owner marker ' + name);
    const child = spawn(
      process.execPath,
      [join(checkout, 'tools/agent-api-selftest.mjs')],
      {
        cwd: checkout,
        env: {
          ...process.env,
          FFMPEG: process.env.FFMPEG || 'ffmpeg',
          GJ_CAPTURE_DIR: captures,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    t.after(() => child.kill('SIGKILL'));
    let output = '';
    for (const stream of [child.stdout, child.stderr])
      stream.on('data', (data) => {
        output += data;
      });
    const [code, signal] = await once(child, 'close');
    assert.deepEqual([code, signal], [0, null], output);
    assert.match(output, /Passed \d+, failed 0/);
    console.log(output.trim());
    assert.deepEqual((await readdir(captures)).sort(), markers.sort());
    for (const name of markers)
      assert.equal(
        await readFile(join(captures, name), 'utf8'),
        'synthetic owner marker ' + name,
      );
  },
);
