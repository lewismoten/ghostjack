// One configurable root for bridge captures and offline camera fixtures.
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  mkdirSync,
  readlinkSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

const configuredCaptureDir = process.env.GJ_CAPTURE_DIR
  ? resolve(process.env.GJ_CAPTURE_DIR)
  : join(dirname(fileURLToPath(import.meta.url)), '..', 'captures');
// Pin every consumer (including locks, recordings, speech and cleanup) to the
// same startup target. A configured symlink may be retargeted while we run.
mkdirSync(configuredCaptureDir, { recursive: true });
export const CAPTURE_DIR = realpathSync(configuredCaptureDir);
// Everything here belongs to an in-memory agent request and can be recovered
// after any restart, including a crash during transcription.
export const AGENT_MEDIA_DIR = join(CAPTURE_DIR, 'agent-media');

// The link is outside the root so replacing the root cannot discard ownership.
export async function ownCaptureRoot() {
  mkdirSync(CAPTURE_DIR, { recursive: true });
  const lock = `${CAPTURE_DIR}.ghostjack-lock`;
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
    const { release, recovered } = acquireLock(lock);
    try {
      assertNoOverlappingOwner();
      // With no previous lock, existing captures may still belong to a legacy
      // bridge. A completed download need not have any open file handles. Fail
      // closed regardless of file age; stop legacy bridges and drain/remove
      // their captures before cutover. A stale updated lock permits recovery.
      if (!recovered && hasUnmarkedCaptures())
        throw new Error(
          'unmarked captures may belong to a live legacy bridge; stop it and drain captures before starting',
        );
      return release;
    } catch (error) {
      release();
      throw error;
    }
  } finally {
    guard.close();
  }
}

function acquireLock(lock) {
  const owner = String(process.pid);
  let recovered = false;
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
        recovered = true;
        continue;
      }
      if (error.code !== 'EPERM') throw error;
    }
    throw new Error('capture root is already owned by a running bridge');
  }
  const release = () => {
    try {
      if (readlinkSync(lock) === owner) unlinkSync(lock);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  };
  return { release, recovered };
}

function liveLock(lock) {
  let owner;
  try {
    owner = readlinkSync(lock);
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  if (!/^[1-9][0-9]*$/.test(owner))
    throw new Error('invalid capture root ownership lock');
  try {
    process.kill(Number(owner), 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    throw error;
  }
}

function assertNoOverlappingOwner() {
  const refuse = () => {
    throw new Error(
      'overlapping capture root is already owned by a running bridge',
    );
  };
  // Install our lock before checking relatives: simultaneous parent/child
  // acquisitions then see at least one another, so neither can sweep a winner.
  for (let parent = dirname(CAPTURE_DIR); ; parent = dirname(parent)) {
    if (liveLock(`${parent}.ghostjack-lock`)) refuse();
    if (parent === dirname(parent)) break;
  }
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      if (entry.name.endsWith('.ghostjack-lock') && liveLock(file)) refuse();
      // Never follow configured aliases out of this root while looking for
      // descendant markers. Real owners place their locks at canonical paths.
      if (entry.isDirectory()) visit(file);
    }
  };
  visit(CAPTURE_DIR);
}

function hasUnmarkedCaptures() {
  for (const entry of readdirSync(CAPTURE_DIR, { withFileTypes: true })) {
    if (
      /^(?:rec-[0-9a-f]{12}\.mp4|agent-[0-9a-f]{12}\.(?:mp4|wav|m4a))$/.test(
        entry.name,
      )
    )
      return true;
    // Agent jobs are swept recursively, so even an unfamiliar legacy filename
    // in this reserved directory must block that first destructive sweep.
    if (
      entry.name === 'agent-media' &&
      (!entry.isDirectory() || readdirSync(AGENT_MEDIA_DIR).length)
    )
      return true;
  }
  return false;
}
