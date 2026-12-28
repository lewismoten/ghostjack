// A stand-in for src/camera.mjs for offline tests (set GJ_FAKE_CAMERA to this file's path). It touches no
// camera and no network: pictures and a stream file are generated with ffmpeg's test sources into
// captures/ (git-ignored; tools/agent-api-selftest.mjs deletes them). The "talk address" is a local file.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CAPTURE_DIR as DIR } from '../src/capture-paths.mjs';

const FFMPEG = process.env.FFMPEG || '/opt/homebrew/bin/ffmpeg';
export const files = {
  get still() {
    return join(DIR, 'fake-still.jpg');
  },
  get other() {
    return join(DIR, 'fake-other.jpg');
  },
  get small() {
    return join(DIR, 'fake-small.jpg');
  },
  get smallMoving() {
    return join(DIR, 'fake-small2.jpg');
  },
  get stream() {
    return join(DIR, 'fake-stream.mp4');
  },
};
const runEncoder = promisify(execFile);
let encoder;
let stopping = false;

function startupTimeout() {
  const override = Number(process.env.GJ_FAKE_CAMERA_STARTUP_MS);
  return Number.isFinite(override) && override > 0 ? override : 30_000;
}

export async function initialize(timeoutMs = startupTimeout()) {
  stopping = false;
  mkdirSync(DIR, { recursive: true });
  const deadline = performance.now() + timeoutMs;
  const ff = async (...args) => {
    if (stopping) throw new Error('fake camera shutting down');
    const timeout = Math.ceil(deadline - performance.now());
    if (timeout <= 0) throw new Error('fake camera startup deadline exceeded');
    encoder = runEncoder(
      FFMPEG,
      ['-hide_banner', '-loglevel', 'error', '-y', ...args],
      { timeout, killSignal: 'SIGKILL' },
    );
    try {
      await encoder;
    } catch (error) {
      if (
        error.signal === 'SIGKILL' &&
        !stopping &&
        performance.now() >= deadline
      )
        throw new Error('fake camera startup deadline exceeded', {
          cause: error,
        });
      throw error;
    } finally {
      encoder = undefined;
    }
  };
  const still = (src, size, out) =>
    ff('-f', 'lavfi', '-i', `${src}=s=${size}`, '-frames:v', '1', out);
  await still('testsrc', '1920x1080', files.still);
  await still('testsrc2', '1920x1080', files.other);
  await still('testsrc', '640x360', files.small);
  await still('testsrc2', '640x360', files.smallMoving);
  await ff(
    '-f',
    'lavfi',
    '-i',
    'testsrc=s=1920x1080:r=10:d=8',
    '-f',
    'lavfi',
    '-i',
    'sine=f=440:r=16000:d=8',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    files.stream,
  );
}

let movingUntil = 0,
  flips = 0,
  talks = 0;
export const talkFile = (n) => join(DIR, `fake-talk-${n}.flv`);

// While moving, the sub-stream flips between two different pictures; at rest it is constant.
export async function snapshot(profile = 'p0') {
  if (profile !== 'p1') return readFileSync(files.still);
  const flip = Date.now() < movingUntil && ++flips % 2;
  return readFileSync(flip ? files.smallMoving : files.small);
}
export async function move() {
  movingUntil = Date.now() + 900;
}
export const streamUrl = async () => files.stream;
export async function talkUrl() {
  return talkFile(++talks);
}
export const status = async () => ({ night: 'auto', inNightVision: false });
export async function shutdown() {
  stopping = true;
  if (encoder) {
    encoder.child.kill('SIGKILL');
    await encoder.catch(() => {});
  }
}
