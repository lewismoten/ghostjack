// One configurable root for bridge captures and offline camera fixtures.
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';

export const CAPTURE_DIR = process.env.GJ_CAPTURE_DIR
  ? resolve(process.env.GJ_CAPTURE_DIR)
  : join(dirname(fileURLToPath(import.meta.url)), '..', 'captures');
// Everything here belongs to an in-memory agent request and can be recovered
// after any restart, including a crash during transcription.
export const AGENT_MEDIA_DIR = join(CAPTURE_DIR, 'agent-media');

export async function ownCaptureRoot() {
  mkdirSync(CAPTURE_DIR, { recursive: true });
  const root = realpathSync(CAPTURE_DIR);
  // A stable path lock survives replacement of the directory. Its private
  // per-user location needs no write access to the capture volume's parent.
  const locks = join(tmpdir(), `ghostjack-capture-locks-${process.getuid()}`);
  mkdirSync(locks, { recursive: true, mode: 0o700 });
  const info = lstatSync(locks);
  if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077)
    throw new Error('capture ownership lock directory must be private');
  const key = createHash('sha256').update(root).digest('hex');
  const descriptors = [];
  const release = () => {
    // Never unlink a lock file: another process may already have it open.
    for (const fd of descriptors.splice(0).reverse()) closeSync(fd);
  };
  try {
    for (const lock of [
      join(locks, `${key}.ghostjack-lock`),
      join(root, '.ghostjack-lock'),
    ]) {
      const fd = openSync(
        lock,
        constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW,
        0o600,
      );
      descriptors.push(fd);
      await flock(fd);
    }
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

function flock(fd) {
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
      if (code === 0) resolve();
      else
        reject(
          new Error(
            code === 73
              ? 'capture root is already owned by a running bridge'
              : `capture ownership flock failed: ${stderr.trim() || code}`,
          ),
        );
    });
  });
}
