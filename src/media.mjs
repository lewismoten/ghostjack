// Pictures, clips and microphone audio for agents: scaling and cropping snapshots, telling when the
// picture has settled after a move, and short recordings (MP4 clips, WAV or M4A audio) made from a
// fresh RTSP address. One clip or listen at a time, and never while the page's recording runs.
import { setTimeout as sleep } from 'node:timers/promises';
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, statSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { camera } from './camera-select.mjs';
import * as rec from './record.mjs';

export const FFMPEG = process.env.FFMPEG || '/opt/homebrew/bin/ffmpeg';
const DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'captures');
export const children = new Set();

export const clampWidth = (v, def) => {
  const n = Math.round(Number(v));
  if (v === undefined || v === null || v === '' || !Number.isFinite(n))
    return def;
  return Math.max(64, Math.min(1920, n)) & ~1;
};

// [x,y,w,h] as fractions of the picture, or null when missing or unusable.
export function parseCrop(c) {
  if (!Array.isArray(c) || c.length !== 4) return null;
  const n = c.map(Number);
  if (!n.every(Number.isFinite)) return null;
  const [x, y, w, h] = n.map((v) => Math.max(0, Math.min(1, v)));
  return w >= 0.02 && h >= 0.02 && x + w <= 1.001 && y + h <= 1.001
    ? [x, y, w, h]
    : null;
}

// Run ffmpeg with a buffer on stdin and collect stdout.
function pipeFfmpeg(args, input, signal) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const p = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', ...args], {
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const abort = () => p.kill('SIGKILL');
    signal?.addEventListener('abort', abort, { once: true });
    children.add(p);
    const out = [];
    p.stdout.on('data', (d) => out.push(d));
    p.on('error', reject);
    p.on('close', (code) => {
      signal?.removeEventListener('abort', abort);
      children.delete(p);
      if (code !== 0 || !out.length)
        reject(new Error('ffmpeg image conversion failed'));
      else resolve(Buffer.concat(out));
    });
    p.stdin.on('error', () => {});
    p.stdin.end(input);
  });
}

// Crop (fractions) and scale a JPEG to `width` (keeps the aspect). With neither, it comes back as is.
export async function reshapeJpeg(jpg, { crop, width } = {}) {
  if (!crop && !width) return jpg;
  const vf = [];
  if (crop) {
    const [x, y, w, h] = crop;
    vf.push(`crop=iw*${w}:ih*${h}:iw*${x}:ih*${y}`);
  }
  vf.push(`scale=${width || 1280}:-2`);
  return pipeFfmpeg(
    [
      '-f',
      'image2pipe',
      '-i',
      'pipe:0',
      '-vf',
      vf.join(','),
      '-frames:v',
      '1',
      '-f',
      'mjpeg',
      '-q:v',
      '3',
      'pipe:1',
    ],
    jpg,
  );
}

// A 64x36 grayscale thumbnail of a JPEG (2304 bytes), to compare pictures cheaply.
const thumb = (jpg, signal) =>
  pipeFfmpeg(
    [
      '-f',
      'image2pipe',
      '-i',
      'pipe:0',
      '-vf',
      'scale=64:36,format=gray',
      '-frames:v',
      '1',
      '-f',
      'rawvideo',
      'pipe:1',
    ],
    jpg,
    signal,
  );
export function meanAbsDiff(a, b) {
  if (!a.length || a.length !== b.length) return 255;
  let s = 0;
  for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]);
  return s / a.length;
}

// A read already sent to the shared camera session can outlive its caller.
// Keep at most one settling read outstanding, even for cameras that ignore abort.
let readingSnapshot = false;

// Two similar thumbnails indicate arrival. One deadline covers pauses, camera reads and ffmpeg.
export async function waitSettled(
  maxMs,
  { startMs = 500, pollMs = 150, threshold = 2 } = {},
) {
  const end = performance.now() + maxMs;
  const controller = new AbortController();
  const { signal } = controller;
  async function poll() {
    let prev = null;
    await sleep(startMs, null, { signal });
    while (performance.now() < end) {
      if (!readingSnapshot) {
        readingSnapshot = true;
        let jpg;
        try {
          jpg = await camera.snapshot('p1', { signal });
        } finally {
          readingSnapshot = false;
        }
        if (signal.aborted || performance.now() >= end) return false;
        const t = await thumb(jpg, signal);
        if (prev && meanAbsDiff(prev, t) < threshold)
          return performance.now() < end;
        prev = t;
      }
      await sleep(pollMs, null, { signal });
    }
    return false;
  }
  let timer;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => {
      resolve(false);
      controller.abort();
    }, maxMs);
  });
  try {
    return await Promise.race([poll(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

// ffmpeg input options for a camera address (rtsp:// gets TCP; anything else is a test file).
const inputArgs = (url) => [
  ...(url.startsWith('rtsp://') ? ['-rtsp_transport', 'tcp'] : []),
  '-i',
  url,
];

const captureFiles = new Set();
let activeCapture = null;

export function removeCapture(file) {
  rmSync(file, { force: true });
  captureFiles.delete(file);
}

export async function cleanup() {
  await activeCapture?.cancel();
  for (const file of captureFiles) removeCapture(file);
}

// The caller owns a successful file until it calls removeCapture; shutdown collects it too.
function capture(seconds, ext, outArgs) {
  const file = join(DIR, `agent-${randomBytes(6).toString('hex')}.${ext}`);
  const release = rec.reserveCapture();
  let proc = null,
    canceled = false;
  function cancel() {
    canceled = true;
    if (proc) {
      proc.kill('SIGKILL');
      return done.catch(() => {});
    }
    // A pending URL has no file or child. Its continuation checks canceled before spawning.
  }
  activeCapture = { cancel };
  const stopped = () => Object.assign(new Error('canceled'), { code: 499 });
  const done = (async () => {
    try {
      mkdirSync(DIR, { recursive: true });
      const url = await camera.streamUrl();
      if (canceled) throw stopped();
      captureFiles.add(file);
      await new Promise((resolve, reject) => {
        proc = spawn(
          FFMPEG,
          [
            '-hide_banner',
            '-loglevel',
            'error',
            ...inputArgs(url),
            '-t',
            String(seconds),
            ...outArgs,
            '-y',
            file,
          ],
          { stdio: ['ignore', 'ignore', 'ignore'] },
        );
        children.add(proc);
        const t = setTimeout(() => proc.kill('SIGKILL'), (seconds + 20) * 1000);
        proc.on('error', reject);
        proc.on('close', (code) => {
          clearTimeout(t);
          children.delete(proc);
          code === 0 || canceled
            ? resolve()
            : reject(new Error('ffmpeg could not record'));
        });
      });
      if (canceled) throw stopped();
      if (statSync(file).size < 500) throw new Error('nothing was recorded');
      return file;
    } catch (e) {
      removeCapture(file);
      throw e;
    } finally {
      activeCapture = null;
      release();
    }
  })();
  return { done, cancel };
}

// An MP4 clip. Re-encodes (H.264, scaled) only when width is under 1920; at 1920 the video is copied.
export function clip(seconds, width, audio) {
  const v =
    width >= 1920
      ? ['-c:v', 'copy']
      : [
          '-vf',
          `scale=${width}:-2`,
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '28',
          '-pix_fmt',
          'yuv420p',
        ];
  const a = audio ? ['-c:a', 'aac', '-ar', '16000', '-ac', '1'] : ['-an'];
  return capture(seconds, 'mp4', [
    '-map',
    '0:v:0',
    ...(audio ? ['-map', '0:a:0?'] : []),
    ...v,
    ...a,
    '-movflags',
    '+faststart',
  ]);
}

// Microphone audio only (no video decoded): 16 kHz mono WAV, or AAC in M4A.
export function listen(seconds, format = 'wav') {
  const m4a = format === 'm4a';
  return capture(seconds, m4a ? 'm4a' : 'wav', [
    '-vn',
    '-map',
    '0:a:0',
    ...(m4a
      ? ['-c:a', 'aac', '-ar', '16000', '-ac', '1', '-b:a', '48k']
      : ['-c:a', 'pcm_s16le', '-ar', '16000', '-ac', '1']),
  ]);
}
