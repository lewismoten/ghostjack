// One configurable root for bridge captures and offline camera fixtures.
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';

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

const LOCK_NAME = '.ghostjack-lock';
const LOCK_SUFFIX = '.ghostjack-lock';

export async function ownCaptureRoot() {
  mkdirSync(CAPTURE_DIR, { recursive: true });
  // A stable path lock survives replacement of the directory. Its private
  // per-user location needs no write access to the capture volume's parent.
  const locks = lockDirectory();
  const descriptors = [];
  const release = () => {
    // Never unlink a lock file: another process may already have it open.
    for (const fd of descriptors.splice(0).reverse()) closeSync(fd);
  };
  try {
    await flock(
      openSync(pathLock(locks, CAPTURE_DIR), createFlags, 0o600),
      descriptors,
    );
    // The volume lock lives inside the root. If it already existed, a previous
    // flock-based bridge owned this root, so its captures are marked.
    let recovered = false;
    let fd;
    try {
      fd = openSync(
        join(CAPTURE_DIR, LOCK_NAME),
        createFlags | constants.O_EXCL,
        0o600,
      );
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      recovered = true;
      fd = openSync(join(CAPTURE_DIR, LOCK_NAME), createFlags, 0o600);
    }
    await flock(fd, descriptors);
    // Both of our locks are held before looking at relatives: simultaneous
    // parent/child acquisitions then see one another, so neither sweeps a
    // winner's captures.
    await assertNoOverlappingOwner(locks);
    // With no previous lock, existing captures may still belong to a legacy
    // bridge. A completed download need not have any open file handles. Fail
    // closed regardless of file age; stop legacy bridges and drain/remove
    // their captures before cutover. An existing volume lock permits recovery.
    if (!recovered && hasUnmarkedCaptures())
      throw new Error(
        'unmarked captures may belong to a live legacy bridge; stop it and drain captures before starting',
      );
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

const createFlags = constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW;
const probeFlags = constants.O_RDWR | constants.O_NOFOLLOW;

function lockDirectory() {
  const locks = join(tmpdir(), `ghostjack-capture-locks-${process.getuid()}`);
  mkdirSync(locks, { recursive: true, mode: 0o700 });
  const info = lstatSync(locks);
  if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077)
    throw new Error('capture ownership lock directory must be private');
  return locks;
}

function pathLock(locks, root) {
  const key = createHash('sha256').update(root).digest('hex');
  return join(locks, `${key}${LOCK_SUFFIX}`);
}

// Take ownership of an open lock file, keeping the descriptor so the lock is
// held until release. On failure the descriptor is still tracked for release.
async function flock(fd, descriptors) {
  descriptors.push(fd);
  const status = await tryFlock(fd);
  if (status === 73)
    throw new Error('capture root is already owned by a running bridge');
  if (status !== 0)
    throw new Error(`capture ownership flock failed: ${status}`);
}

function tryFlock(fd) {
  // Node has no flock API. Perl's core Fcntl works on macOS and Linux. The
  // helper locks inherited fd 3, sharing the bridge's open file description;
  // its exit closes only its copy. The kernel releases ownership when the
  // bridge closes its descriptor or exits, even before it is reaped.
  return new Promise((resolve, reject) => {
    const child = spawn(
      'perl',
      [
        '-MFcntl=:flock',
        '-e',
        'open(my $lock, "+<&=3") or die "open lock: $!"; ' +
          'flock($lock, LOCK_EX | LOCK_NB) or do { ' +
          'exit 73 if $!{EWOULDBLOCK} || $!{EAGAIN}; die "flock: $!"; };',
      ],
      { stdio: ['ignore', 'ignore', 'pipe', fd] },
    );
    let stderr = '';
    child.stderr.on('data', (data) => (stderr += data));
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0 || code === 73) resolve(code);
      else resolve(stderr.trim() || String(code));
    });
  });
}

// True when another process holds this lock file. A missing file means no
// owner ever used it. The probe takes the lock only for an instant.
async function lockHeld(file) {
  let fd;
  try {
    fd = openSync(file, probeFlags);
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    // A symlink (legacy PID lock) or unreadable file is not ours to judge.
    throw error;
  }
  try {
    const status = await tryFlock(fd);
    if (status === 73) return true;
    if (status !== 0)
      throw new Error(`capture ownership flock failed: ${status}`);
    return false;
  } finally {
    closeSync(fd);
  }
}

async function assertNoOverlappingOwner(locks) {
  const refuse = () => {
    throw new Error(
      'overlapping capture root is already owned by a running bridge',
    );
  };
  // Ancestors are canonical already (CAPTURE_DIR is a real path), so an owner
  // of one holds the path lock for that directory and a volume lock inside it.
  for (let parent = dirname(CAPTURE_DIR); ; parent = dirname(parent)) {
    if (
      (await lockHeld(pathLock(locks, parent))) ||
      (await lockHeld(join(parent, LOCK_NAME)))
    )
      refuse();
    if (parent === dirname(parent)) break;
  }
  const visit = async (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      // Our own volume lock is held by us; descendants' locks are theirs.
      if (
        entry.name === LOCK_NAME &&
        dir !== CAPTURE_DIR &&
        entry.isFile() &&
        (await lockHeld(file))
      )
        refuse();
      // Never follow configured aliases out of this root while looking for
      // descendant markers. Real owners place their locks at canonical paths.
      if (entry.isDirectory()) await visit(file);
    }
  };
  await visit(CAPTURE_DIR);
  // A descendant's path lock is keyed by hash, so it cannot be enumerated; its
  // volume lock inside that directory is what the scan above finds.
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
