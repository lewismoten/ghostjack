// One configurable root for bridge captures and offline camera fixtures.
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  mkdirSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

export const CAPTURE_DIR = process.env.GJ_CAPTURE_DIR
  ? resolve(process.env.GJ_CAPTURE_DIR)
  : join(dirname(fileURLToPath(import.meta.url)), '..', 'captures');
// Everything here belongs to an in-memory agent request and can be recovered
// after any restart, including a crash during transcription.
export const AGENT_MEDIA_DIR = join(CAPTURE_DIR, 'agent-media');

// The link is outside the root so replacing the root cannot discard ownership.
export async function ownCaptureRoot() {
  mkdirSync(CAPTURE_DIR, { recursive: true });
  const lock = `${realpathSync(CAPTURE_DIR)}.ghostjack-lock`;
  // Serialize acquisition and stale-lock recovery. A kernel-owned socket is
  // released even if its process dies halfway through recovery. Hash collisions
  // only serialize unrelated roots; an occupied port eventually fails closed.
  const port =
    49152 + (createHash('sha256').update(lock).digest().readUInt16BE() % 16384);
  const guard = createServer();
  const deadline = Date.now() + 2000;
  for (;;) {
    try {
      await new Promise((resolve, reject) => {
        guard.once('error', reject);
        guard.listen(port, '127.0.0.1', () => {
          guard.removeListener('error', reject);
          resolve();
        });
      });
      break;
    } catch (error) {
      if (error.code !== 'EADDRINUSE' || Date.now() >= deadline) throw error;
      await delay(25);
    }
  }
  try {
    return acquireLock(lock);
  } finally {
    guard.close();
  }
}

function acquireLock(lock) {
  const owner = String(process.pid);
  for (;;) {
    try {
      symlinkSync(owner, lock);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    let previous;
    try {
      previous = readlinkSync(lock);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    if (!/^[1-9][0-9]*$/.test(previous))
      throw new Error('invalid capture root ownership lock');
    try {
      process.kill(Number(previous), 0);
    } catch (error) {
      if (error.code === 'ESRCH') {
        try {
          unlinkSync(lock);
        } catch (e) {
          if (e.code !== 'ENOENT') throw e;
        }
        continue;
      }
      if (error.code !== 'EPERM') throw error;
    }
    throw new Error('capture root is already owned by a running bridge');
  }
  return () => {
    try {
      if (readlinkSync(lock) === owner) unlinkSync(lock);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  };
}
