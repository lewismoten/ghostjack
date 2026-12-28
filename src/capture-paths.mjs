// One configurable root for bridge captures and offline camera fixtures.
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { opendir } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';

const configured =
  process.env.GJ_CAPTURE_DIR ||
  join(dirname(fileURLToPath(import.meta.url)), '..', 'captures');
// Resolve the prefix through the last ".." in the filesystem before joining or
// creating the suffix. A missing prefix fails without creating either target.
const parts = configured.split(sep);
const lastParent = parts.lastIndexOf('..');
const configuredCaptureDir =
  lastParent < 0
    ? configured
    : join(
        realpathSync.native(parts.slice(0, lastParent + 1).join(sep)),
        ...parts.slice(lastParent + 1),
      );
mkdirSync(configuredCaptureDir, { recursive: true });
// A symlink's own target can also contain symlinks followed by '..'.
const canonicalRoot = realpathSync.native(configuredCaptureDir);
// Standalone tools use the canonical path. The bridge publishes inode-bound
// paths to all consumers before it initializes the camera or serves requests.
export let CAPTURE_DIR = canonicalRoot;
export let AGENT_MEDIA_DIR = join(CAPTURE_DIR, 'agent-media');

const LOCK_NAME = '.ghostjack-lock';
const VALIDATION_NAME = '.ghostjack-validated';
const LEGACY_CAPTURE =
  /^(?:rec-[0-9a-f]{12}\.mp4|agent-[0-9a-f]{12}\.(?:mp4|wav|m4a))$/;
export function isCaptureFile(entry) {
  return entry.isFile() && LEGACY_CAPTURE.test(entry.name);
}

// Keep the lock namespace with the capture configuration selected at import.
const lockParent = tmpdir();
const SCAN_ENTRY_LIMIT = 100_000;
let owner;

// Every media path remains bound to the acquired inode. Check that binding
// before new work or a sweep; the canonical pathname may now name a stranger.
export function assertCaptureRootIdentity() {
  if (owner) assertIdentity(CAPTURE_DIR, owner.identity);
}

// A deleted directory cannot accept new files. Q1171 permits recording again
// once the operator restores it. Admit that volume under the existing path
// lock. Jobs already in flight keep the paths of their own generation.
export async function captureDirectory() {
  if (owner && fstatSync(owner.dirFd).nlink === 0) {
    const current = owner;
    current.pending ??= current.admit().finally(() => {
      current.pending = null;
    });
    await current.pending;
  }
  assertCaptureRootIdentity();
  return CAPTURE_DIR;
}

export async function ownCaptureRoot() {
  const locks = lockDirectory();
  const descriptors = [];
  const current = {
    dirFd: null,
    identity: null,
    admit,
    pending: null,
    released: false,
  };
  async function admit() {
    // Serialize only admissions. The winner keeps its path and volume locks
    // after releasing this election flock, so the next overlapping root loses.
    const election = openSync(join(locks, 'admission'), createFlags, 0o600);
    const acquired = [];
    try {
      await checkFlock(election, true);
      if (current.dirFd === null)
        await flock(
          openSync(pathLock(locks, canonicalRoot), createFlags, 0o600),
          acquired,
        );
      await assertNoAncestorOwner(locks);
      if (realpathSync.native(canonicalRoot) !== canonicalRoot)
        throw new Error('capture root changed during admission');
      const dirFd = openSync(
        canonicalRoot,
        constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      acquired.push(dirFd);
      const identity = fstatSync(dirFd, { bigint: true });
      // Child encoders need to open the same directory as the bridge. Both
      // paths refer to an open identity even after a canonical ancestor moves.
      const root =
        process.platform === 'darwin'
          ? `/.vol/${identity.dev}/${identity.ino}`
          : `/proc/${process.pid}/fd/${dirFd}`;
      assertIdentity(root, identity);
      const volume = openSync(join(root, LOCK_NAME), createFlags, 0o600);
      await flock(volume, acquired);
      await validateVolume(root, identity, dirFd);
      if (current.released) throw new Error('capture root ownership released');
      // Keep old directory descriptors alive until release. Reusing an fd
      // while a download or an encoder still names it would redirect that job.
      descriptors.push(...acquired.splice(0));
      current.dirFd = dirFd;
      current.identity = identity;
      CAPTURE_DIR = root;
      AGENT_MEDIA_DIR = join(root, 'agent-media');
    } finally {
      for (const fd of acquired.reverse()) closeSync(fd);
      closeSync(election);
    }
  }
  await admit();
  owner = current;
  return () => {
    if (current.released) return;
    current.released = true;
    owner = null;
    for (const fd of descriptors.splice(0).reverse()) closeSync(fd);
    CAPTURE_DIR = canonicalRoot;
    AGENT_MEDIA_DIR = join(canonicalRoot, 'agent-media');
  };
}

function assertIdentity(path, expected) {
  const actual = statSync(path, { bigint: true });
  if (actual.dev !== expected.dev || actual.ino !== expected.ino)
    throw new Error('capture directory identity changed');
}

const createFlags = constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW;
const probeFlags =
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

function lockDirectory() {
  const locks = join(lockParent, `ghostjack-capture-locks-${process.getuid()}`);
  mkdirSync(locks, { recursive: true, mode: 0o700 });
  const info = lstatSync(locks);
  if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077)
    throw new Error('capture ownership lock directory must be private');
  return locks;
}

function pathLock(locks, root) {
  const key = createHash('sha256').update(root).digest('hex');
  return join(locks, `${key}${LOCK_NAME}`);
}

// Take ownership of an open lock file, keeping the descriptor so the lock is
// held until release. On failure the descriptor is still tracked for release.
async function flock(fd, descriptors) {
  descriptors.push(fd);
  await checkFlock(fd);
}

async function checkFlock(fd, wait = false) {
  const status = await tryFlock(fd, wait ? 'LOCK_EX' : 'LOCK_EX | LOCK_NB');
  if (status === 73)
    throw new Error('capture root is already owned by a running bridge');
  if (status !== 0)
    throw new Error(`capture ownership flock failed: ${status}`);
}

function tryFlock(fd, operation) {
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
        'open(my $lock, "<&=3") or die "open lock: $!"; ' +
          `flock($lock, ${operation}) or do { ` +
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
// owner is visible there. Shared probes conflict only with exclusive owners.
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
    if (!fstatSync(fd).isFile())
      throw new Error('capture ownership marker must be a regular file');
    const status = await tryFlock(fd, 'LOCK_SH | LOCK_NB');
    if (status === 73) return true;
    if (status !== 0)
      throw new Error(`capture ownership flock failed: ${status}`);
    return false;
  } finally {
    closeSync(fd);
  }
}

function refuseOverlap() {
  throw new Error(
    'overlapping capture root is already owned by a running bridge',
  );
}

async function assertNoAncestorOwner(locks) {
  for (let parent = dirname(canonicalRoot); ; parent = dirname(parent)) {
    if (
      (await lockHeld(pathLock(locks, parent))) ||
      (await lockHeld(join(parent, LOCK_NAME)))
    )
      refuseOverlap();
    if (parent === dirname(parent)) break;
  }
}

function validationProof(identity) {
  return Buffer.from(`ghostjack-admitted-v1 ${identity.dev} ${identity.ino}\n`);
}

function hasValidation(root, proof) {
  const saved = Buffer.alloc(proof.length);
  let fd;
  try {
    fd = openSync(join(root, VALIDATION_NAME), probeFlags);
    const info = fstatSync(fd);
    return (
      info.isFile() &&
      info.size === saved.length &&
      readSync(fd, saved, 0, saved.length, 0) === saved.length &&
      saved.equals(proof)
    );
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

async function validateVolume(root, identity, dirFd) {
  const proof = validationProof(identity);
  const admitted = hasValidation(root, proof);
  await scanRoot(root, admitted);
  if (realpathSync.native(canonicalRoot) !== canonicalRoot)
    throw new Error('capture root changed during admission');
  assertIdentity(canonicalRoot, identity);
  if (!admitted) {
    // The flock inode must never be replaced. Publish successful validation
    // separately, so a refusal, partial write or death before rename cannot
    // license a later sweep. Old lock contents alone are ambiguous.
    const temp = join(
      root,
      `${VALIDATION_NAME}.${randomBytes(6).toString('hex')}.tmp`,
    );
    let pending;
    try {
      pending = openSync(
        temp,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
        0o600,
      );
      writeFileSync(pending, proof);
      fsyncSync(pending);
      closeSync(pending);
      pending = undefined;
      renameSync(temp, join(root, VALIDATION_NAME));
    } finally {
      if (pending !== undefined) closeSync(pending);
      rmSync(temp, { force: true });
    }
  }
  fsyncSync(dirFd);
}

async function scanRoot(root, admitted) {
  // Read in batches without following directory aliases or recursing on the
  // JS stack. Check legacy names in the same pass as descendant volume locks.
  const pending = [root];
  const agentDir = join(root, 'agent-media');
  let unmarked = false;
  let entries = 0;
  while (pending.length) {
    const dir = pending.pop();
    let reservedMarkers = 0;
    for await (const entry of await opendir(dir)) {
      if (++entries > SCAN_ENTRY_LIMIT)
        throw new Error(
          `capture ownership scan exceeded ${SCAN_ENTRY_LIMIT} entries; use a smaller capture root`,
        );
      const file = join(dir, entry.name);
      if (
        dir !== root &&
        entry.name === LOCK_NAME &&
        entry.isFile() &&
        (await lockHeld(file))
      )
        refuseOverlap();
      if (!admitted) {
        if (dir === root && isCaptureFile(entry)) unmarked = true;
        if (dir === agentDir) {
          if (
            entry.isFile() &&
            [LOCK_NAME, VALIDATION_NAME].includes(entry.name)
          )
            reservedMarkers++;
          else unmarked = true;
        }
        if (file === agentDir && !entry.isDirectory()) unmarked = true;
      }
      if (entry.isDirectory()) pending.push(file);
    }
    // The overlap probe above already excluded a live child. Only the
    // complete metadata pair from an admitted child is safe to sweep.
    if (
      reservedMarkers &&
      (reservedMarkers !== 2 ||
        lstatSync(join(dir, LOCK_NAME)).size !== 0 ||
        !hasValidation(dir, validationProof(statSync(dir, { bigint: true }))))
    )
      unmarked = true;
  }
  if (unmarked)
    throw new Error(
      'unmarked captures may belong to a live legacy bridge; stop it and drain captures before starting',
    );
}
