// Q1606: Stop must not kill an encoder that is still finishing its file.
// Run: node --test tools/record-stop-test.mjs
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'gj-rec-stop-'));
// A fake encoder: it ignores the quit request on stdin, and after the
// interrupt signal keeps writing for 3 seconds before exiting 255 like ffmpeg.
const encoder = join(dir, 'ffmpeg');
writeFileSync(
  encoder,
  `#!${process.execPath}
const fs = require('node:fs');
const file = process.argv[process.argv.length - 1];
fs.writeFileSync(file, Buffer.alloc(4096));
process.stdin.resume();
process.on('SIGINT', () => {
  const end = Date.now() + 3000;
  const timer = setInterval(() => {
    fs.appendFileSync(file, Buffer.alloc(1024));
    if (Date.now() >= end) process.exit(255);
  }, 200);
});
setInterval(() => {}, 1000);
`,
);
chmodSync(encoder, 0o755);
const camera = join(dir, 'camera.mjs');
writeFileSync(camera, "export const streamUrl = async () => 'synthetic';\n");
process.env.FFMPEG = encoder;
process.env.GJ_FAKE_CAMERA = camera;
process.env.GJ_CAPTURE_DIR = join(dir, 'captures');
const record = await import('../src/record.mjs');

test('Q1606 an encoder still writing after the interrupt is allowed to finish', async (t) => {
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const started = await record.start();
  const stopped = Date.now();
  const result = await record.stop(started.id);
  const took = Date.now() - stopped;
  assert.equal(result.status, 'ready', JSON.stringify(result));
  assert.ok(result.bytes > 4096, 'the clip keeps its late writes');
  assert.ok(took > 10500, `finished after the old 10 s deadline (${took} ms)`);
  const files = readdirSync(join(dir, 'captures')).filter((f) =>
    f.endsWith('.mp4'),
  );
  assert.equal(files.length, 1);
  assert.equal(record.remove(started.id), true);
});
