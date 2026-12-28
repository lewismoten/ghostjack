// One configurable root for bridge captures and offline camera fixtures.
import { basename, dirname, isAbsolute, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  ftruncateSync,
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
import {
  setImmediate as yieldTurn,
  setTimeout as sleep,
} from 'node:timers/promises';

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

// All bridges for a user share one election, even with different TMPDIRs.
const lockParent = process.env.GJ_LOCK_PARENT || '/tmp';
const ADMISSION_TIMEOUT_MS = 10_000;
const ELECTION_TIMEOUT_MS = 30_000;
const MAX_ELECTION_WAIT_MS = 2_147_483_647; // Largest Node child-process timer.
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
    registrationFd: null,
    dirFd: null,
    identity: null,
    admit,
    pending: null,
    released: false,
  };
  async function admit() {
    // Serialize only admissions. The winner keeps its path and volume locks
    // after releasing this election flock, so the next overlapping root loses.
    const key = pathLock(locks, canonicalRoot);
    const election = openSync(join(locks, 'admission'), createFlags, 0o600);
    const acquired = [];
    try {
      await waitForElection(election);
      const deadline = performance.now() + ADMISSION_TIMEOUT_MS;
      // Refuse an owned ancestor before creating an unregistered path lock.
      await assertNoAncestorOwner(locks, deadline);
      if (current.dirFd === null) {
        const fd = openSync(key, createFlags, 0o600);
        await flock(fd, acquired, deadline);
        // A hash alone cannot identify a removed root. Keep its path on the
        // locked inode, including when admission later refuses this root.
        ftruncateSync(fd, 0);
        writeFileSync(fd, `ghostjack-root-v1\n${canonicalRoot}`);
      }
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
      acquired.push(volume);
      const registration =
        current.registrationFd ?? openSync(key + '.owner', createFlags, 0o600);
      if (current.registrationFd === null) acquired.push(registration);
      const status = await lockHelper(
        [
          'register',
          locks,
          basename(key),
          root,
          String(identity.dev),
          String(identity.ino),
        ],
        deadline,
        volume,
        registration,
      );
      if (status === 72) refuseOverlap();
      if (status === 73) throw alreadyOwned();
      if (status !== 0 && status !== 74) throw flockFailure(status);
      await validateVolume(root, identity, dirFd, status === 74, deadline);
      if (current.released) throw new Error('capture root ownership released');
      // Keep old directory descriptors alive until release. Reusing an fd
      // while a download or an encoder still names it would redirect that job.
      descriptors.push(...acquired.splice(0));
      current.registrationFd = registration;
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
  if (!isAbsolute(lockParent))
    throw new Error('GJ_LOCK_PARENT must be an absolute path');
  const locks = join(lockParent, `ghostjack-capture-locks-${process.getuid()}`);
  mkdirSync(locks, { recursive: true, mode: 0o700 });
  const info = lstatSync(locks);
  if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077)
    throw new Error('capture ownership lock directory must be private');
  return realpathSync(locks);
}

function pathLock(locks, root) {
  const key = createHash('sha256').update(root).digest('hex');
  return join(locks, `${key}${LOCK_NAME}`);
}

// Take ownership of an open lock file, keeping the descriptor so the lock is
// held until release. On failure the descriptor is still tracked for release.
async function flock(fd, descriptors, deadline) {
  descriptors.push(fd);
  await checkFlock(fd, deadline);
}

function flockFailure(status) {
  return new Error(`capture ownership flock failed: ${status}`);
}

function alreadyOwned() {
  return new Error('capture root is already owned by a running bridge');
}

async function checkFlock(fd, deadline, action = 'try') {
  const status = await lockHelper([action], deadline, fd);
  if (status === 73) throw alreadyOwned();
  if (status !== 0) throw flockFailure(status);
}

function electionTimeout() {
  return new Error('another capture admission attempt appears stuck');
}

async function waitForElection(fd) {
  const override = Number(process.env.GJ_ADMISSION_WAIT_MS);
  const timeout =
    Number.isFinite(override) && override > 0
      ? Math.min(override, MAX_ELECTION_WAIT_MS)
      : ELECTION_TIMEOUT_MS;
  const deadline = performance.now() + timeout;
  while (true) {
    if (performance.now() >= deadline) throw electionTimeout();
    const status = await lockHelper(['try'], deadline, fd, electionTimeout);
    if (status === 0) return;
    if (status !== 73) throw flockFailure(status);
    const delay = deadline - performance.now();
    if (delay <= 0) throw electionTimeout();
    await sleep(Math.min(50, delay));
  }
}

function inspectionTimeout() {
  return new Error(
    'capture ownership inspection timed out; use a smaller capture root or stop older bridges and retry',
  );
}

function remaining(deadline) {
  const ms = Math.ceil(deadline - performance.now());
  if (ms <= 0) throw inspectionTimeout();
  return ms;
}

// Perl's flock on an inherited fd shares Node's open file description.
// Wait for the helper to exit, including on timeout, before releasing the
// election or the descriptors it was inspecting.
const helper = fileURLToPath(new URL('./capture-owners.pl', import.meta.url));
function lockHelper(args, deadline, ...fds) {
  const timeoutError =
    typeof fds.at(-1) === 'function' ? fds.pop() : inspectionTimeout;
  return new Promise((resolve, reject) => {
    const ms = Math.ceil(deadline - performance.now());
    if (ms <= 0) return reject(timeoutError());
    const child = spawn('perl', [helper, ...args], {
      stdio: ['ignore', 'ignore', 'pipe', ...fds],
      timeout: ms,
      killSignal: 'SIGKILL',
    });
    const stderr = Buffer.alloc(4096);
    let size = 0;
    child.stderr.on('data', (data) => {
      size += data.copy(stderr, size);
    });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      const timedOut = signal === 'SIGKILL' || performance.now() >= deadline;
      // Let this I/O turn deliver pending stderr, then close our end even if a
      // descendant of the reaped helper still holds the writer.
      setImmediate(() => {
        child.stderr.destroy();
        if (timedOut) reject(timeoutError());
        else if (code !== 0 && size)
          reject(flockFailure(stderr.toString('utf8', 0, size).trim()));
        else resolve(code ?? signal);
      });
    });
  });
}

// True when another process holds this lock file. A missing file means no
// owner is visible there. Shared probes conflict only with exclusive owners.
async function lockHeld(file, deadline) {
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
    const status = await lockHelper(['probe'], deadline, fd);
    if (status === 73) return true;
    if (status !== 0) throw flockFailure(status);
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

async function assertNoAncestorOwner(locks, deadline) {
  // The filesystem root used to refuse itself when it probed its own lock.
  if (dirname(canonicalRoot) === canonicalRoot)
    throw new Error('capture root cannot be the filesystem root');
  for (let parent = dirname(canonicalRoot); ; parent = dirname(parent)) {
    if (
      (await lockHeld(pathLock(locks, parent), deadline)) ||
      (await lockHeld(join(parent, LOCK_NAME), deadline))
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

async function validateVolume(
  root,
  identity,
  dirFd,
  inspectDescendants,
  deadline,
) {
  const proof = validationProof(identity);
  const admitted = hasValidation(root, proof);
  let timer;
  try {
    await Promise.race([
      scanRoot(root, admitted, inspectDescendants, deadline),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(inspectionTimeout()),
          remaining(deadline),
        );
      }),
    ]);
  } catch (error) {
    if (error.code === 'EACCES')
      throw new Error(
        inspectDescendants
          ? 'capture ownership inspection needs read access to check for an unindexed bridge; stop the older bridge or restore access and retry'
          : 'capture ownership inspection needs read access to the capture root and its reserved media directory',
        { cause: error },
      );
    throw error;
  } finally {
    clearTimeout(timer);
  }
  remaining(deadline);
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

async function scanRoot(root, admitted, inspectDescendants, deadline) {
  // Unvalidated media can only be at the top level or inside agent-media.
  // Walk other subtrees solely for a live owner without a usable index entry.
  const pending = [root];
  const agentDir = join(root, 'agent-media');
  let unmarked = false;
  let entries = 0;
  while (pending.length) {
    const dir = pending.pop();
    let reservedMarkers = 0;
    await yieldTurn();
    remaining(deadline);
    for await (const entry of await opendir(dir)) {
      if (++entries > SCAN_ENTRY_LIMIT)
        throw new Error(
          `capture ownership scan exceeded ${SCAN_ENTRY_LIMIT} entries; use a smaller capture root`,
        );
      if (entries % 128 === 0) await yieldTurn();
      remaining(deadline);
      const file = join(dir, entry.name);
      if (
        inspectDescendants &&
        dir !== root &&
        entry.name === LOCK_NAME &&
        entry.isFile() &&
        (await lockHeld(file, deadline))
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
      if (
        entry.isDirectory() &&
        (inspectDescendants || (!admitted && file === agentDir))
      )
        pending.push(file);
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
