// Copied into a temporary bridge directory by agent-media-test.mjs.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const file = (name) => new URL(name, import.meta.url);
const mark = (name) => appendFileSync(file(name), '1');
async function delay(name, signal) {
  if (existsSync(file(name)))
    await sleep(Number(readFileSync(file(name))), null, { signal });
}
export async function status() {
  return { night: '', inNightVision: false };
}
export async function move() {
  mark('move-request');
  await delay('move-delay');
  // A gate holds the acknowledgment until the test removes it.
  while (existsSync(file('move-gate'))) await sleep(10);
  mark('move-ack');
}
export async function streamUrl() {
  mark('stream-request');
  await delay('stream-delay');
  // A gate holds the address until the test removes it.
  while (existsSync(file('stream-gate'))) await sleep(10);
  mark('stream-answer');
  if (existsSync(file('stream-error'))) throw new Error('stream unavailable');
  // A test-owned address, such as a loopback RTSP stand-in.
  if (existsSync(file('stream-url')))
    return readFileSync(file('stream-url'), 'utf8');
  if (existsSync(file('stream.mp4'))) return fileURLToPath(file('stream.mp4'));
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
  } else {
    mark('full-snapshot-request');
    while (existsSync(file('snapshot-gate'))) await sleep(10, null, { signal });
    await delay('full-snapshot-delay', signal);
  }
  return existsSync(file('still.jpg'))
    ? readFileSync(file('still.jpg'))
    : Buffer.from('synthetic still');
}
// Each request is logged; the speech publish writes its file next to this one.
export async function talkUrl() {
  mark('talk-request');
  return fileURLToPath(file('talk-out.flv'));
}
export const shutdown = async () => {};
