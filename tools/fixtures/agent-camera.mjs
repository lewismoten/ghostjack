// Copied into a temporary bridge directory by agent-media-test.mjs.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const file = (name) => new URL(name, import.meta.url);
const mark = (name) => appendFileSync(file(name), '1');
async function delay(name, signal) {
  if (existsSync(file(name)))
    await sleep(Number(readFileSync(file(name))), null, { signal });
}
export async function move() {
  mark('move-request');
  await delay('move-delay');
  mark('move-ack');
}
export async function streamUrl() {
  mark('stream-request');
  await delay('stream-delay');
  if (existsSync(file('stream-error'))) throw new Error('stream unavailable');
  return existsSync(file('stream.wav'))
    ? fileURLToPath(file('stream.wav'))
    : 'synthetic';
}
export async function snapshot(profile, { signal } = {}) {
  if (profile === 'p1') {
    mark('snapshot-request');
    await delay(
      'snapshot-delay',
      existsSync(file('ignore-abort')) ? undefined : signal,
    );
    mark('snapshot-complete');
  }
  return existsSync(file('still.jpg'))
    ? readFileSync(file('still.jpg'))
    : Buffer.from('synthetic still');
}
export const shutdown = async () => {};
