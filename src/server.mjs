// Ghost Jack bridge: a small HTTP API in front of the camera session, plus the control page in web/.
// Binds 127.0.0.1 by default. Every /api route except /api/hello needs the bearer token.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  closeSync,
  openSync,
  readSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  chmodSync,
  createReadStream,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  cleanShotName,
  MAX_SHOTS,
  validSavedShots,
} from '../web/saved-shots.js';
import { camera } from './camera-select.mjs';
import * as speech from './say.mjs';
import * as rec from './record.mjs';
import * as media from './media.mjs';
import * as asker from './ask.mjs';
import { ownCaptureRoot } from './capture-paths.mjs';

const PORT = Number(process.env.PORT) || 8787;
const HOST = process.env.HOST || '127.0.0.1';
const FFMPEG = process.env.FFMPEG || '/opt/homebrew/bin/ffmpeg';
const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');
const ALLOWED_ORIGIN = 'https://lewismoten.github.io';

function loadToken() {
  const dir = join(homedir(), '.config', 'ghostjack');
  const file = join(dir, 'token');
  // The project used to be called tethys-camera: carry its token over once.
  const old = join(homedir(), '.config', 'tethys-camera', 'token');
  if (!existsSync(file) && existsSync(old)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    renameSync(old, file);
    chmodSync(file, 0o600);
  }
  if (existsSync(file)) return readFileSync(file, 'utf8').trim();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const t = randomBytes(24).toString('base64url');
  writeFileSync(file, t + '\n', { mode: 0o600 });
  chmodSync(file, 0o600);
  console.log(`Access token (created once; stored in ${file}):\n  ${t}`);
  return t;
}
const TOKEN = loadToken();

function authorized(req) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  let given = m?.[1];
  if (!given) given = new URL(req.url, 'http://x').searchParams.get('token'); // <video>/<img> cannot send headers
  if (!given) return false;
  const a = Buffer.from(given),
    b = Buffer.from(TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

function cors(req, res) {
  const origin = req.headers.origin;
  if (origin === ALLOWED_ORIGIN) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Authorization, Content-Type',
    );
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    res.setHeader('Access-Control-Max-Age', '600');
    res.setHeader(
      'Access-Control-Expose-Headers',
      'Content-Disposition, Content-Length, X-Recording-Capped, X-GJ-Snapshot-Pose',
    );
  }
}

// A camera setting from a request body: a real number (0 included), never
// null, a string or NaN, which Number() would quietly turn into 0 or NaN.
const isSetting = (v) => typeof v === 'number' && Number.isFinite(v);

const json = (res, code, obj) => {
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(obj));
};

async function readBody(req, emptyBody = {}) {
  const body = await readRaw(req, 4096);
  if (!body.length) return emptyBody;
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    throw Object.assign(new Error('invalid JSON'), { code: 400 });
  }
}

async function readObjectBody(req) {
  const body = await readBody(req, null);
  if (body === null || typeof body !== 'object' || Array.isArray(body))
    throw Object.assign(new Error('JSON object needed'), { code: 400 });
  return body;
}

// A raw request body, at most `max` bytes.
async function readRaw(req, max) {
  const parts = [];
  let n = 0;
  for await (const c of req) {
    n += c.length;
    if (n > max)
      throw Object.assign(new Error(`body is ${max} bytes at most`), {
        code: 413,
      });
    parts.push(c);
  }
  return Buffer.concat(parts);
}

const AIM_KEYS = ['pan', 'tilt', 'panMin', 'panMax', 'tiltMin', 'tiltMax'];
// Lens numbers from Find limits (degrees, degrees per move unit): decimals kept to 2 places.
const AIM_LENS = { fovH: [10, 170], fovV: [5, 120], tiltDegPerUnit: [0.01, 5] };
// Shared aim state (estimated pan and tilt in move units, plus the neck's measured range), so agents and
// other browsers see what the page learned. Kept in the owner's config folder, never in the repo.
const AIM_FILE = join(homedir(), '.config', 'ghostjack', 'aim.json');
const OPEN_MOVE_TIMEOUT_MS = 60_000;
let aim = {
  updated: 0,
  revision: 0,
  issued: 0,
  motion: 0,
  untracked: 0,
  openMoves: [],
  moveTimers: {},
  unmeasured: [],
  journal: [],
  resets: [],
};
// The target of a goto whose arrival two matching previews have not yet
// confirmed: `{pan, tilt, motion}` in the record's own coordinates, where
// `motion` is the dispatch that set it (Q1534), or absent.
const samePose = (a, b) => !!a && a.pan === b.pan && a.tilt === b.tilt;
const isCoordinate = (n) => Number.isSafeInteger(n) && Math.abs(n) <= 100000;
const isPose = (v) =>
  !!v && typeof v === 'object' && [v.pan, v.tilt].every(isCoordinate);
const isCount = (n) => Number.isSafeInteger(n) && n >= 0;
const isMarker = (v) =>
  isPose(v) && (v.motion === undefined || isCount(v.motion));
// Build the whole record from aim.json before installing any of it (Q1533).
// Genuinely absent legacy fields take their defaults. A coordinate that is
// present but unusable makes the position unknown until a writer publishes
// one, bad ticket metadata becomes an evicted (unmeasured) mark, and a pending
// target that cannot be read still waits at the saved pose.
function loadAim(saved) {
  const next = {
    updated: 0,
    revision: 0,
    issued: 0,
    motion: 0,
    untracked: 0,
    openMoves: [],
    moveTimers: {},
    unmeasured: [],
    journal: [],
    resets: [],
  };
  if (!saved || typeof saved !== 'object' || Array.isArray(saved))
    return { ...next, poseUnknown: true };
  const has = (k) => saved[k] !== undefined && saved[k] !== null;
  if (Number.isFinite(saved.updated)) next.updated = saved.updated;
  for (const k of ['revision', 'issued', 'motion', 'untracked'])
    if (isCount(saved[k])) next[k] = saved[k];
  if (typeof saved.writer === 'string' && /^[\w-]{1,64}$/.test(saved.writer))
    next.writer = saved.writer;
  for (const k of ['pan', 'tilt']) {
    if (isCoordinate(saved[k])) next[k] = saved[k];
    else if (has(k)) next.poseUnknown = true;
  }
  // An unreadable axis leaves no estimate to show: drop both.
  if (next.poseUnknown) {
    delete next.pan;
    delete next.tilt;
  }
  // Any saved value means it was set; only a published pose clears it, and a
  // cleared record omits the field (Q1527). The saved estimate stays.
  if (saved.poseUnknown !== undefined) next.poseUnknown = true;
  // Limits and lens numbers are optional: keep only the usable ones.
  for (const k of ['panMin', 'panMax', 'tiltMin', 'tiltMax'])
    if (isCoordinate(saved[k])) next[k] = saved[k];
  for (const [k, [lo, hi]] of Object.entries(AIM_LENS))
    if (Number.isFinite(saved[k]) && saved[k] >= lo && saved[k] <= hi)
      next[k] = saved[k];
  const tickets = (k) =>
    Array.isArray(saved[k]) && saved[k].every(Number.isSafeInteger);
  let evicted = saved.evictedUnmeasured === true;
  for (const k of ['openMoves', 'unmeasured']) {
    if (tickets(k)) next[k] = [...saved[k]];
    else if (saved[k] !== undefined) evicted = true;
  }
  // Grant each surviving ticket one replay window, including tickets from
  // older bridges that stored wall-clock ages. Later clean stops save the
  // unused grace. A crash during grace cannot grant the same window again.
  const now = performance.now();
  for (const id of next.openMoves) {
    const timer = saved.moveTimers?.[id];
    const left = timer?.graceGiven
      ? (timer.remainingMs ?? 0)
      : OPEN_MOVE_TIMEOUT_MS;
    next.moveTimers[id] = {
      graceGiven: true,
      deadline:
        now +
        (Number.isFinite(left)
          ? Math.max(0, Math.min(left, OPEN_MOVE_TIMEOUT_MS))
          : 0),
    };
  }
  // Older records can still list an unmeasured ticket outside the open window.
  if (next.unmeasured.some((id) => !next.openMoves.includes(id))) {
    evicted = true;
    next.unmeasured = next.unmeasured.filter((id) =>
      next.openMoves.includes(id),
    );
  }
  if (evicted) next.evictedUnmeasured = true;
  else if (saved.evictedUnmeasured === false) next.evictedUnmeasured = false;
  if (Array.isArray(saved.journal))
    next.journal = saved.journal.filter(
      (e) =>
        e &&
        typeof e.attempt === 'string' &&
        /^[\w-]{1,64}$/.test(e.attempt) &&
        [e.dx, e.dy].every(Number.isSafeInteger) &&
        (e.ticket === undefined || Number.isSafeInteger(e.ticket)),
    );
  if (Array.isArray(saved.resets))
    next.resets = saved.resets.filter((id) => typeof id === 'string');
  const marker = saved.unconfirmedArrival;
  if (isMarker(marker)) {
    // A later dispatch retired it even if that write never landed (Q1534).
    if ((marker.motion ?? next.motion) >= next.motion)
      next.unconfirmedArrival = {
        pan: marker.pan,
        tilt: marker.tilt,
        motion: marker.motion ?? next.motion,
      };
  } else if (marker !== undefined && marker !== null && marker !== false)
    // Q1522 saved a bare flag for the pose it had just written (Q1526). An
    // unreadable marker still means an arrival nobody confirmed.
    next.unconfirmedArrival = {
      pan: next.pan ?? 0,
      tilt: next.tilt ?? 0,
      motion: next.motion,
    };
  return next;
}
function recoverAim() {
  try {
    aim = loadAim(JSON.parse(readFileSync(AIM_FILE, 'utf8')));
  } catch (e) {
    // A record that exists but cannot be parsed is a position nobody knows.
    if (e.code !== 'ENOENT') aim = { ...aim, poseUnknown: true };
  }
}

function persistAim(next, saveRemainingGrace = false) {
  mkdirSync(dirname(AIM_FILE), { recursive: true, mode: 0o700 });
  const tmp = AIM_FILE + '.tmp';
  // Deadlines use this process's monotonic clock. Only granted grace and,
  // at a clean stop, its remaining duration have meaning on another boot.
  const moveTimers = {};
  for (const [id, timer] of Object.entries(next.moveTimers)) {
    if (timer.graceGiven) {
      moveTimers[id] = { graceGiven: true };
      if (saveRemainingGrace)
        moveTimers[id].remainingMs = Math.max(
          0,
          timer.deadline - performance.now(),
        );
    }
  }
  writeFileSync(tmp, JSON.stringify({ ...next, moveTimers }), { mode: 0o600 });
  renameSync(tmp, AIM_FILE);
  aim = next;
  scheduleMoveExpiry();
  return aim;
}
// A random ID for this run of the bridge. Pages compare revision and issued
// counters only within one run: a bridge restarted with an older or restored
// aim.json can report lower counters than a browser remembers (Q1516).
let AIM_BOOT = randomBytes(6).toString('hex');
// The next aim revision. aim.json may hold any safe integer, and past the
// largest one adding one repeats a value, so a snapshot stamp and a page's
// revision check could not tell two positions apart. At that limit, start a
// new run ID, as a restart would, and count again from one (Q1566).
// This only proposes the pair: a write that is refused or fails to save must
// leave the run ID alone, so callers adopt the boot once the write has been
// committed (Q1567).
function nextRevision() {
  if (aim.revision < Number.MAX_SAFE_INTEGER)
    return { revision: aim.revision + 1, boot: AIM_BOOT };
  return { revision: 1, boot: randomBytes(6).toString('hex') };
}
function adoptBoot(boot) {
  if (boot === AIM_BOOT) return;
  AIM_BOOT = boot;
  nudgeRevisions = undefined;
}
// A page needs the journal owner of each still-open ticket after a restart.
// Closed attempts and the movement history stay on the bridge.
function aimView(record) {
  const shared = { ...record, boot: AIM_BOOT };
  shared.openAttempts = Object.fromEntries(
    (record.journal ?? [])
      .filter(({ ticket }) => record.openMoves.includes(ticket))
      .map(({ ticket, attempt }) => [ticket, attempt]),
  );
  delete shared.journal;
  delete shared.moveTimers;
  delete shared.unconfirmedArrival;
  return shared;
}
// A movement receipt describes a move the camera has already accepted. If the
// disk write fails, keep it in memory (so the reply and a reconcile still
// report it) and retry the write instead of answering with an error (Q1227).
let aimRetry = null;
function commitAim(next) {
  try {
    return persistAim(next);
  } catch (e) {
    aim = next;
    scheduleMoveExpiry();
    console.error(`aim write failed (${e.code ?? 'error'}); retrying`);
    retryAim();
    return aim;
  }
}
function retryAim() {
  if (aimRetry) return;
  aimRetry = setTimeout(() => {
    aimRetry = null;
    try {
      persistAim(aim);
    } catch {
      retryAim();
    }
  }, 1000);
  aimRetry.unref();
}
const MAX_OPEN_MOVES = 32;
function timersFor(openMoves) {
  return Object.fromEntries(
    openMoves.map((id) => [
      id,
      aim.moveTimers[id] ?? {
        deadline: performance.now() + OPEN_MOVE_TIMEOUT_MS,
      },
    ]),
  );
}
let moveExpiry = null;
function scheduleMoveExpiry() {
  clearTimeout(moveExpiry);
  moveExpiry = null;
  if (!aim.openMoves.length) return;
  const oldest = Math.min(
    ...aim.openMoves.map((id) => aim.moveTimers[id].deadline),
  );
  moveExpiry = setTimeout(
    () => {
      moveExpiry = null;
      const expired = new Set(
        aim.openMoves.filter(
          (id) => performance.now() >= aim.moveTimers[id].deadline,
        ),
      );
      if (!expired.size) return scheduleMoveExpiry();
      const openMoves = aim.openMoves.filter((id) => !expired.has(id));
      // Silence cannot confirm a displacement. Retire the receipt but keep
      // goto blocked until a new origin is published, with a fresh revision
      // so an older in-flight save cannot erase the uncertainty (Q1545).
      const { revision, boot } = nextRevision();
      commitAim({
        ...aim,
        openMoves,
        moveTimers: timersFor(openMoves),
        unmeasured: aim.unmeasured.filter((id) => !expired.has(id)),
        poseUnknown: true,
        updated: Date.now(),
        revision,
        writer: undefined,
      });
      adoptBoot(boot);
    },
    Math.max(0, Math.ceil(oldest - performance.now())),
  );
  moveExpiry.unref();
}
// Accepted movements by the page's movement ID, so a page whose reply was lost
// can still learn the displacement and ticket, even after a restart (Q1227).
const MAX_JOURNAL = 64;
const journaled = (attempt) =>
  aim.journal?.find((entry) => entry.attempt === attempt);
// Revisions in this interval differ only by newly issued nudge tickets.
// The settled coordinates are identical throughout, within this boot.
let nudgeRevisions;
// Nudges leave a ticket open for the page's measured displacement. For travel
// the bridge already knows the displacement it sent to the camera.
function movementReceipt(b, accepted, travel) {
  if (b.trackAim !== true) {
    // The camera moved, but nobody will settle its displacement here: the
    // shared estimate is stale until a pose is published again (Q1527).
    markPoseUnknown();
    return {};
  }
  const ticket = aim.issued + 1;
  const journal = [
    ...(aim.journal ?? []),
    ...(b.attempt === undefined
      ? []
      : [{ attempt: b.attempt, dx: accepted.dx, dy: accepted.dy, ticket }]),
  ].slice(-MAX_JOURNAL);
  if (travel) {
    // Travel has a known, clamped displacement. Commit the endpoint and its
    // ticket together before replying, even if the page has already gone away.
    const { revision, boot } = nextRevision();
    const shared = commitAim({
      ...aim,
      pan: (aim.pan ?? b.origin?.pan ?? 0) + accepted.dx,
      tilt: (aim.tilt ?? b.origin?.tilt ?? 0) + accepted.dy,
      updated: Date.now(),
      revision,
      writer: undefined,
      issued: ticket,
      journal,
    });
    adoptBoot(boot);
    return { ticket, aim: aimView(shared) };
  }
  // A receipt whose reply was lost may never be settled (Q1210). Bound its
  // age as well as the ticket window (Q1545); a page still holding a retired
  // ticket drops it on its next read instead of replaying it.
  // A Strip scan step's displacement is known only once a picture measures
  // it. Its ticket stays unmeasured here, for every browser and device, until
  // a write settles it or Find limits resets the origin (Q1460).
  const openMoves = [...aim.openMoves, ticket].slice(-MAX_OPEN_MOVES);
  const unmeasured = aim.unmeasured.filter((id) => openMoves.includes(id));
  const evictedUnmeasured =
    aim.evictedUnmeasured || unmeasured.length < aim.unmeasured.length;
  if (b.unmeasured === true) unmeasured.push(ticket);
  const evicted = aim.openMoves.length >= MAX_OPEN_MOVES;
  const { revision, boot } = nextRevision();
  // A new run ID starts a new interval at this revision (Q1566).
  const base =
    boot !== AIM_BOOT
      ? revision
      : nudgeRevisions?.latest === aim.revision
        ? nudgeRevisions.base
        : aim.revision;
  commitAim({
    ...aim,
    issued: ticket,
    // A reset without a measured ticket boundary relies on this revision
    // to prove no nudge was accepted after the caller read the pose.
    revision,
    writer: undefined,
    openMoves,
    moveTimers: timersFor(openMoves),
    ...(evicted && { poseUnknown: true }),
    unmeasured,
    evictedUnmeasured,
    journal,
  });
  adoptBoot(boot);
  nudgeRevisions = evicted ? undefined : { base, latest: revision };
  return { ticket, boot: AIM_BOOT };
}
const MAX_RESETS = 32;
// The camera may stand anywhere relative to the shared estimate: after an
// untracked step, or a motor command whose acknowledgment was lost (Q1527,
// Q1529); after a dispatch whose aim write never landed before a restart
// (Q1534); or when aim.json's coordinates cannot be read (Q1533). Goto
// refuses to plan from it until a re-center or Find limits (a write with a
// reset ID) or a direct pose write without settlement publishes a new pose.
function markPoseUnknown() {
  if (!aim.poseUnknown) commitAim({ ...aim, poseUnknown: true });
}
// Why goto cannot plan an absolute trip from the shared estimate, or null.
function aimUnusable() {
  if (aim.poseUnknown)
    return 'the shared position is unknown after an untracked, unacknowledged or unrecorded move, or an unreadable saved record; re-center or run Find limits first';
  if (aim.evictedUnmeasured)
    return 'a Strip scan step left the shared position unmeasured; run Find limits first';
  if (aim.openMoves.length)
    return 'the shared position omits unsettled moves; retry after they are saved';
  return null;
}
// `arrival` is the target of the goto that just dispatched: its endpoint
// stays unconfirmed until two previews match there.
function setAim(b, arrival = null) {
  const { settle } = b;
  if (
    settle &&
    (!Number.isSafeInteger(settle.revision) ||
      (settle.writer !== undefined &&
        (typeof settle.writer !== 'string' ||
          !/^[\w-]{1,64}$/.test(settle.writer))) ||
      !Array.isArray(settle.tickets) ||
      !settle.tickets.every(Number.isSafeInteger) ||
      (settle.reset !== undefined &&
        (typeof settle.reset !== 'string' || !WRITE_ID.test(settle.reset))) ||
      (settle.measuredThrough !== undefined &&
        (!settle.reset || !isCount(settle.measuredThrough))) ||
      (settle.untracked !== undefined && !isCount(settle.untracked)))
  )
    throw Object.assign(new Error('invalid aim settlement'), { code: 400 });
  const tickets = new Set(settle?.tickets);
  // A caller settling named, still-open receipts can use the same settled
  // coordinates it observed before those nudges. Resets require the exact
  // revision, since they can also retire tickets the caller never named.
  const baseRevision =
    tickets.size && !settle.reset && nudgeRevisions?.latest === aim.revision
      ? nudgeRevisions.base
      : aim.revision;
  if (
    settle &&
    (settle.revision < baseRevision ||
      settle.revision > aim.revision ||
      (settle.measuredThrough !== undefined &&
        settle.measuredThrough > aim.issued) ||
      ((tickets.size || settle.boot !== undefined) &&
        settle.boot !== AIM_BOOT) ||
      !settle.tickets.every((id) => aim.openMoves.includes(id)) ||
      // A measured reset names the spot of its final observation. Tickets
      // account for tracked moves since (measuredThrough), but once a
      // dispatch without a ticket (a goto, an untracked step) has moved the
      // camera, a revision rebase after a 409 cannot make it true again: the
      // page has to measure anew (Q1531).
      (settle.reset &&
        settle.untracked !== undefined &&
        settle.untracked !== aim.untracked))
  )
    throw Object.assign(new Error('aim changed'), { code: 409 });
  // A reset only supersedes displacements when it actually names a pose.
  const published =
    (!settle || settle.reset) &&
    ![b.pan, b.tilt].some((v) => v === null || v === undefined);
  const resetThrough = settle?.reset
    ? (settle.measuredThrough ?? aim.issued)
    : null;
  // A new origin supersedes every older displacement, including a tracked
  // nudge whose reply nobody received. A measured reset covers only its
  // observed ticket prefix; a legacy re-center covers the current read.
  if (settle?.reset && published)
    for (const id of aim.openMoves) if (id <= resetThrough) tickets.add(id);
  const openMoves = aim.openMoves.filter((id) => !tickets.has(id));
  // Rotating the run ID waits until this write is saved (Q1567).
  const { revision, boot } = nextRevision();
  const n = {
    updated: Date.now(),
    revision,
    issued: aim.issued,
    motion: aim.motion,
    untracked: aim.untracked,
    unconfirmedArrival: arrival ?? aim.unconfirmedArrival,
    ...(settle?.writer && { writer: settle.writer }),
    openMoves,
    moveTimers: timersFor(openMoves),
    unmeasured: aim.unmeasured.filter((id) => !tickets.has(id)),
    // Evicted tickets cannot be named again. Only Find limits measuring a
    // new origin clears this flag. Re-center also has a reset ID, and a
    // delayed calibration cannot vouch for moves issued since it started.
    evictedUnmeasured:
      !!aim.evictedUnmeasured &&
      !(settle?.reset && settle.measuredThrough === aim.issued),
    journal: aim.journal ?? [],
    // Pages recognize their own committed re-centers by these IDs, even after
    // later writes from other browsers (Q1228).
    resets: [
      ...(aim.resets ?? []),
      ...(settle?.reset ? [settle.reset] : []),
    ].slice(-MAX_RESETS),
  };
  // A re-center, Find limits or a direct pose write names where the camera
  // is now; an ordinary page save can still omit an untracked step (Q1527).
  // An expired ticket is no longer in openMoves. A reset measured before
  // later tickets were issued cannot vouch for their displacement even if
  // they have expired in the meantime (Q1545).
  if (
    aim.poseUnknown &&
    (arrival ||
      !published ||
      (resetThrough !== null && resetThrough < aim.issued))
  )
    n.poseUnknown = true;
  for (const k of AIM_KEYS) {
    if (b[k] === null || b[k] === undefined) continue;
    const v = Number(b[k]);
    if (!Number.isFinite(v) || Math.abs(v) > 100000)
      throw Object.assign(new Error(`${k} must be a small number`), {
        code: 400,
      });
    n[k] = Math.round(v);
  }
  for (const [k, [lo, hi]] of Object.entries(AIM_LENS)) {
    if (b[k] === null || b[k] === undefined) continue;
    const v = Number(b[k]);
    if (!Number.isFinite(v) || v < lo || v > hi)
      throw Object.assign(new Error(`${k} must be between ${lo} and ${hi}`), {
        code: 400,
      });
    n[k] = Math.round(v * 100) / 100;
  }
  // A re-center names the current spot anew without moving: the pending
  // target moves into the new coordinates with it. So does settling an older
  // move's ticket: the correction belongs to the same physical arrival, and
  // must reach the pending target in this same write (Q1528). Later moves
  // have already retired the target when the camera accepted them.
  const pending = n.unconfirmedArrival;
  if (!arrival && pending && (settle?.reset || tickets.size))
    n.unconfirmedArrival = {
      ...pending,
      pan: pending.pan + (n.pan ?? 0) - (aim.pan ?? 0),
      tilt: pending.tilt + (n.tilt ?? 0) - (aim.tilt ?? 0),
    };
  if (!isMarker(n.unconfirmedArrival)) delete n.unconfirmedArrival;
  const saved = arrival ? commitAim(n) : persistAim(n);
  adoptBoot(boot);
  return saved;
}

// Saved shots: nine numbered slots of pan, tilt and zoom, like the preset
// keypad on a camera controller (null = an empty slot). Positions are in the same estimated units as the aim.
const SHOTS_FILE = join(homedir(), '.config', 'ghostjack', 'shots.json');
// Room for whitespace and escaped Unicode even in a full nine-slot list.
const SHOTS_FILE_LIMIT = 16 * 1024;
// Undefined until a valid file has been read or written. An invalid
// replacement of a known list is a conflict until repaired.
let shots;
// A missing file on first startup means there are no saved shots. During
// recovery it can be part of a rename, so keep retrying until a valid list loads.
let shotsError = null;
let shotsRetry = null;
let shotsDelay = 500;
function loadShots() {
  try {
    const fd = openSync(SHOTS_FILE, 'r');
    const bytes = Buffer.alloc(SHOTS_FILE_LIMIT + 1);
    let size = 0;
    try {
      while (size < bytes.length) {
        const n = readSync(fd, bytes, size, bytes.length - size, null);
        if (!n) break;
        size += n;
      }
    } finally {
      closeSync(fd);
    }
    if (size > SHOTS_FILE_LIMIT)
      throw Object.assign(
        new Error(
          'Repair shots.json on the bridge: file too large; compact it to 16 KiB or less.',
        ),
        { code: shots ? 409 : 503 },
      );
    const list = JSON.parse(bytes.toString('utf8', 0, size));
    if (!validSavedShots(list))
      throw Object.assign(
        new Error(
          'Repair shots.json on the bridge: expected up to nine valid saved shots.',
        ),
        { code: shots ? 409 : 503 },
      );
    shots = list;
    shotsError = null;
  } catch (e) {
    if (e?.code !== 'ENOENT' || shots || shotsError) shotsError = e;
  }
  clearTimeout(shotsRetry);
  shotsRetry = null;
  if (shotsError) {
    // keep trying with a growing pause (up to 30 s) until the file reads
    shotsRetry = setTimeout(loadShots, shotsDelay);
    shotsRetry.unref();
    shotsDelay = Math.min(shotsDelay * 2, 30000);
  } else shotsDelay = 500;
  return !shotsError;
}
loadShots();
function getShots() {
  if (!loadShots()) {
    if (shotsError.code === 503 || shotsError.code === 409) throw shotsError;
    throw Object.assign(
      new Error('saved shots exist but cannot be read yet; try again soon'),
      { code: 503 },
    );
  }
  return shots ?? [];
}
function writeShots(list) {
  if (!Array.isArray(list) || list.length > MAX_SHOTS)
    throw Object.assign(new Error(`up to ${MAX_SHOTS} shots`), { code: 400 });
  const num = (v, lim) => {
    const n = Number(v);
    if (!Number.isFinite(n) || Math.abs(n) > lim)
      throw Object.assign(new Error('positions must be small numbers'), {
        code: 400,
      });
    return n;
  };
  const next = list.map((s) => {
    if (s === null) return null; // an empty slot
    const name = cleanShotName(s?.name);
    if (!name)
      throw Object.assign(new Error('each shot needs a name'), { code: 400 });
    let crop = null;
    if (s.crop != null) {
      if (!Array.isArray(s.crop) || s.crop.length !== 4)
        throw Object.assign(new Error('invalid crop'), { code: 400 });
      crop = s.crop.map((v) => Math.round(num(v, 1) * 1000) / 1000);
      if (!media.parseCrop(crop) || crop.some((v) => v < 0))
        throw Object.assign(new Error('invalid crop'), { code: 400 });
    }
    return {
      name,
      pan: Math.round(num(s.pan, 10000)),
      tilt: Math.round(num(s.tilt, 10000)),
      crop,
    };
  });
  mkdirSync(dirname(SHOTS_FILE), { recursive: true, mode: 0o700 });
  const tmp = SHOTS_FILE + '.' + randomBytes(8).toString('hex') + '.tmp';
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(next));
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, SHOTS_FILE);
  } catch (error) {
    unlinkSync(tmp);
    throw error;
  }
  shots = next;
  return shots;
}
function setShot(slot, shot) {
  if (!Number.isInteger(slot) || slot < 1 || slot > MAX_SHOTS)
    throw Object.assign(new Error(`slot must be between 1 and ${MAX_SHOTS}`), {
      code: 400,
    });
  // Read the current list only after the body is complete. This copy, edit,
  // validation and synchronous file write never yield, so every shots writer
  // in this bridge observes the preceding write, including whole-list writes.
  const current = getShots();
  const list = Array.from({ length: Math.max(current.length, slot) }, (_, i) =>
    i === slot - 1 ? shot : (current[i] ?? null),
  );
  return writeShots(list);
}
// A page gives up on a slot write it got no answer to (Q875), but the request
// may still reach the bridge later. Each slot write may carry a write id; the
// page then asks to abandon that id. The answer is final: either the write
// already happened, or the bridge refuses it if it ever arrives. Ids are kept
// by age, not count (Q1195): ten minutes is twice the time Node lets a request
// take to arrive (its default requestTimeout), so a late body can't outlive
// its fence. Both lists are in memory; a restart drops any request in flight.
const WRITE_ID = /^[\w-]{1,64}$/;
const WRITE_MEMORY_MS = 10 * 60 * 1000;
const MAX_ABANDONED = 10000;
const appliedWrites = new Map(); // id -> time, oldest first
const abandonedWrites = new Map();
function forgetOld(map) {
  const now = Date.now();
  for (const [id, at] of map) {
    if (now - at < WRITE_MEMORY_MS) break;
    map.delete(id);
  }
}
function remember(map, id) {
  forgetOld(map);
  map.delete(id);
  map.set(id, Date.now());
}
function abandonWrite(id) {
  if (typeof id !== 'string' || !WRITE_ID.test(id))
    throw Object.assign(new Error('write must be a short id'), { code: 400 });
  if (appliedWrites.has(id)) return { applied: true };
  forgetOld(abandonedWrites);
  // Refuse rather than evict a fence; the page retries the abandon later.
  if (!abandonedWrites.has(id) && abandonedWrites.size >= MAX_ABANDONED)
    throw Object.assign(new Error('too many abandoned saves; try later'), {
      code: 503,
    });
  remember(abandonedWrites, id);
  return { applied: false };
}
// A travel move (going to a saved shot or re-centering) is one long step at
// full speed instead of many small ones. The camera can't cancel it, so the
// bridge refuses other moves until it should have arrived.
const MS_PER_UNIT = 70; // a guess: a step of 10 at speed 100 takes about 0.7 s
const travelMs = (dx, dy) =>
  Math.round(
    (Math.max(Math.abs(dx), Math.abs(dy)) +
      Math.min(Math.abs(dx), Math.abs(dy)) / 2) *
      MS_PER_UNIT +
      500,
  );

// Getters only: nothing here changes the camera.
const PROBE_NAMES = new Set([
  'ccm_info_get',
  'ccm_misc_get',
  'ccm_osd_get',
  'ccm_speaker_get',
  'ccm_speakers_get',
  'ccm_mic_get',
  'ccm_mics_get',
  'ccm_video_srcs_get',
  'ccm_date_get',
  'ccm_ntp_get',
  'ccm_disk_get',
  'ccm_record_task_get',
  'ccm_alert_action_get',
  'ccm_alert_dev_get',
  'ccm_upgrade_get',
  'ccm_net_get',
  'ccm_dev_info_get',
  'ccm_devs_get',
  'ccm_msg_get',
  'ccm_hardware_test_get',
]);
const SECRET =
  /(^|_)(sn|mac|id|nid|sid|uid|guid|serial|pwd|pass|password|key|token|sess|session|ip|gw|gateway|dns|ssid|bssid|mask|addr|address|user|name|nick|email|phone|qr)($|_)/i;
function redact(v, k = '') {
  if (Array.isArray(v)) return v.map((x) => redact(x, k));
  if (v && typeof v === 'object')
    return Object.fromEntries(
      Object.entries(v).map(([kk, x]) => [kk, redact(x, kk)]),
    );
  if (typeof v === 'string' && v && SECRET.test(k)) return '(masked)';
  // long letter-and-digit runs look like serials or cloud IDs
  if (
    typeof v === 'string' &&
    /[a-z]/i.test(v) &&
    /\d/.test(v) &&
    /^[0-9a-z]{10,}$/i.test(v)
  )
    return '(masked)';
  if (typeof v === 'string' && /([0-9a-f]{2}[:-]){5}[0-9a-f]{2}/i.test(v))
    return '(masked)';
  if (typeof v === 'string' && /\b\d{1,3}(\.\d{1,3}){3}\b/.test(v))
    return '(masked)';
  return v;
}

const clamp = (n, lim) =>
  Math.max(-lim, Math.min(lim, Math.round(Number(n) || 0)));
let movement = null;
let lastDispatch = -Infinity;
// The movement guard outlives a bridge restart (Q1520). The camera cannot
// cancel a step it accepted, so the guard is written before every dispatch
// with wall-clock times: while the acknowledgment is pending it has no end
// yet, then it ends at the estimate. A restart restores what remains; a
// pending record (the camera may have accepted the step at any moment before
// the old process ended) restarts its full estimate from startup.
const GUARD_FILE = join(dirname(AIM_FILE), 'movement-guard.json');
function writeGuard(record) {
  mkdirSync(dirname(GUARD_FILE), { recursive: true, mode: 0o700 });
  const tmp = GUARD_FILE + '.tmp';
  writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
  renameSync(tmp, GUARD_FILE);
}
// Give the record a fixed end: `owner`'s, or just the dispatch cooldown when
// nothing is moving. A failed write leaves the earlier record on disk, which
// only guards longer after a restart.
function saveGuard(owner) {
  try {
    writeGuard({
      ms: owner?.ms ?? 0,
      // The guard covers the one-second dispatch cooldown too.
      until:
        Date.now() +
        Math.max(owner?.until ?? 0, lastDispatch + 1000, performance.now()) -
        performance.now(),
      ...(owner?.travelId && { travelId: owner.travelId }),
      motion: owner?.motion ?? aim.motion,
    });
  } catch (e) {
    console.error(`movement guard write failed (${e.code ?? 'error'})`);
  }
}
function recoverMovementGuard() {
  try {
    const g = JSON.parse(readFileSync(GUARD_FILE, 'utf8'));
    const ms = g?.ms;
    if (
      !Number.isSafeInteger(ms) ||
      ms < 0 ||
      ms > 600000 ||
      (g.until !== null && !Number.isFinite(g.until)) ||
      (g.travelId !== undefined &&
        (typeof g.travelId !== 'string' ||
          !/^[0-9a-f]{12}$/.test(g.travelId))) ||
      (g.motion !== undefined && !isCount(g.motion))
    )
      throw new Error('invalid movement guard');
    // Every dispatch numbers itself in the guard and then in aim.json before
    // calling the camera. A guard ahead of aim.json means that aim write never
    // landed, so nothing says whether the camera took the step: the saved
    // pending target may be obsolete, and the step's endpoint was never
    // published, so the position is unknown (Q1534; conservative where a
    // refusal before the motor command would have kept the target, Q1529).
    if (g.motion > aim.motion) {
      const next = { ...aim, motion: g.motion, poseUnknown: true };
      for (const k of ['unconfirmedArrival', 'pan', 'tilt']) delete next[k];
      commitAim(next);
    }
    // Never longer than one full estimate from now, even if the clock moved.
    const full = Math.max(ms, 1000);
    const left =
      g.until === null ? full : Math.min(full, Math.ceil(g.until - Date.now()));
    if (left > 0) {
      movement = {
        until: performance.now() + left,
        ms,
        travelId: g.travelId,
        motion: g.motion ?? aim.motion,
      };
      if (g.until === null) lastDispatch = performance.now();
      // A pending record now has an end, so later restarts do not extend it.
      if (g.until === null) saveGuard(movement);
    }
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
}

function checkMovement() {
  if (
    performance.now() - lastDispatch < 1000 ||
    (movement && performance.now() < movement.until)
  )
    throw Object.assign(new Error('still moving'), { code: 429 });
}
// Identify only frames taken at one settled bridge position. The dispatch
// counter advances before the motor call, and the revision covers a re-center
// or other change of coordinates without movement.
function snapshotPose() {
  if (
    (movement && performance.now() < movement.until) ||
    aimUnusable() ||
    aim.unconfirmedArrival
  )
    return null;
  return `${AIM_BOOT}/${aim.motion}/${aim.revision}`;
}
function activeTrip() {
  if (!movement?.travelId || performance.now() >= movement.until) return null;
  return {
    travelId: movement.travelId,
    // A move still awaiting camera acknowledgment has no finite deadline yet.
    remainingMs: Number.isFinite(movement.until)
      ? Math.ceil(movement.until - performance.now())
      : null,
  };
}

// A timeout may precede the POST itself. Reserving its id on readback
// fences that late request; an accepted trip keeps its actual displacement.
const travelReplies = new Map();
// Write the uncertainty fence before calling the camera: an exception (or a
// bridge restart) cannot tell us whether it queued the move. Keep this separate
// from aim.json so a failed receipt write still reports an accepted move.
const DISPATCH_FILE = join(dirname(AIM_FILE), 'movement-dispatches.json');
let uncertainDispatches;
function recoverDispatches() {
  try {
    const ids = JSON.parse(readFileSync(DISPATCH_FILE, 'utf8'));
    if (
      !Array.isArray(ids) ||
      !ids.every((id) => typeof id === 'string' && WRITE_ID.test(id))
    )
      throw new Error('invalid movement dispatch fences');
    uncertainDispatches = new Set(ids);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    uncertainDispatches = new Set();
  }
}

function fenceDispatch(attempt) {
  if (attempt === undefined) return;
  // Only acknowledged entries can be retired. Never evict unresolved moves to
  // make room: that would turn an unknown outcome into "never dispatched".
  let durable = new Set();
  try {
    durable = new Set(
      JSON.parse(readFileSync(AIM_FILE, 'utf8')).journal?.map(
        (entry) => entry.attempt,
      ),
    );
  } catch {
    // An in-memory receipt whose write failed cannot retire a durable fence.
  }
  const next = new Set(
    [...uncertainDispatches].filter((id) => !durable.has(id)),
  );
  if (next.size >= 256)
    throw Object.assign(new Error('too many unresolved movement attempts'), {
      code: 503,
    });
  next.add(attempt);
  mkdirSync(dirname(DISPATCH_FILE), { recursive: true, mode: 0o700 });
  const tmp = DISPATCH_FILE + '.tmp';
  writeFileSync(tmp, JSON.stringify([...next]), { mode: 0o600 });
  renameSync(tmp, DISPATCH_FILE);
  uncertainDispatches = next;
}
function reserveTravel(id) {
  if (typeof id !== 'string' || !WRITE_ID.test(id))
    throw Object.assign(new Error('attempt must be a short id'), { code: 400 });
  // A journaled movement stays closed across restarts: never move it twice.
  if (travelReplies.has(id) || journaled(id) || uncertainDispatches.has(id))
    return false;
  travelReplies.set(id, null);
  if (travelReplies.size > 256)
    travelReplies.delete(travelReplies.keys().next().value);
  return true;
}

// `tracked`: the movement gets a ticket (trackAim), so a page can account
// for it; every other dispatch also advances `untracked` (Q1531).
async function dispatchMove(dx, dy, speed, ms, travelId, attempt, tracked) {
  checkMovement();
  // The movement counters number dispatches and tickets for every page and
  // snapshot stamp. One that cannot advance any more would repeat a number,
  // so refuse the move before it reaches the camera (Q1566).
  if (
    [aim.motion, aim.issued, aim.untracked].some(
      (n) => n >= Number.MAX_SAFE_INTEGER,
    )
  )
    throw Object.assign(
      new Error(
        'the saved movement counters are exhausted; reset them in aim.json',
      ),
      { code: 503 },
    );
  // Each dispatch has a number (its movement generation), written with the
  // guard and with the aim record (Q1531, Q1534).
  const motion = aim.motion + 1;
  // Durable before the camera can accept the step; a failed write refuses it
  // before the attempt is fenced, so it still reconciles as not-dispatched.
  writeGuard({ ms, until: null, ...(travelId && { travelId }), motion });
  try {
    fenceDispatch(attempt);
  } catch (e) {
    saveGuard(movement); // Never dispatched: put back the earlier guard.
    throw e;
  }
  const owner = { until: Infinity, ms, travelId, motion };
  movement = owner;
  // Number the dispatch in aim.json too (Q1534). The previous goto's pending
  // target stays until the camera accepts this step (Q1529), restamped into
  // this generation so a restart after a refusal before the motor command
  // still finds it current. Only an accepted step retires it, below.
  const pending = aim.unconfirmedArrival;
  commitAim({
    ...aim,
    motion,
    untracked: aim.untracked + (tracked ? 0 : 1),
    unconfirmedArrival: pending && { ...pending, motion },
  });
  try {
    lastDispatch = performance.now();
    await camera.move(dx, dy, speed);
  } catch (e) {
    // Refused before the motor command went out: nothing moved, so the
    // earlier uncertainty stands (Q1529). Otherwise the camera may have
    // queued the step: the guard below holds and the position is unknown.
    if (e?.moveSent !== false) markPoseUnknown();
    throw e;
  } finally {
    // An uncertain acknowledgment can still mean the camera queued the move.
    owner.until = performance.now() + ms;
    if (movement === owner) saveGuard(owner);
  }
  // The accepted step retires an earlier goto's unconfirmed arrival: the guard
  // now covers this one, and a goto that moves records its own target (Q1526).
  // Only an accepted step does: a failed call keeps it (Q1529).
  clearArrival();
  return owner;
}

function clearArrival() {
  if (aim.unconfirmedArrival)
    commitAim({ ...aim, unconfirmedArrival: undefined });
}

function finishMovement(owner) {
  if (owner && movement === owner && Number.isFinite(owner.until)) {
    const until = Math.min(owner.until, performance.now() + 1000);
    if (until < owner.until) {
      owner.until = until;
      saveGuard(owner);
    }
  }
}
const saySlots = new Set(); // Shared by say, play and ask.
function reserveSaySlot() {
  const now = Date.now();
  for (const slot of saySlots) {
    if (now - slot.time <= 60000) break;
    saySlots.delete(slot);
  }
  if (saySlots.size >= 10) return null;
  const slot = { time: now };
  saySlots.add(slot);
  return slot;
}
const children = media.children;

async function stream(req, res, profile) {
  // Own the viewer's disconnect before the address lookup: Stop can close the
  // response while the camera is still answering, and then no worker may start.
  let p = null,
    gone = false;
  res.on('close', () => {
    gone = true;
    p?.kill('SIGKILL');
  });
  const url = await camera.streamUrl(profile); // never logged or sent to the client
  if (gone || res.destroyed) return;
  // Fragmented MP4: H.264 copied as-is (no re-encode), AAC copied. Low latency (0.1.2): no input
  // buffering, a short probe, and a fragment every 0.5 s (not only at keyframes: the camera sends one
  // about every 4.8 s, which made the picture 5 to 10 s late), each flushed as soon as it is written.
  p = spawn(
    FFMPEG,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-fflags',
      'nobuffer',
      '-flags',
      'low_delay',
      '-probesize',
      '32k',
      '-analyzeduration',
      '0',
      '-rtsp_transport',
      'tcp',
      '-i',
      url,
      '-c',
      'copy',
      '-movflags',
      'frag_keyframe+empty_moov+default_base_moof',
      '-frag_duration',
      '500000',
      '-flush_packets',
      '1',
      '-f',
      'mp4',
      'pipe:1',
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  children.add(p);
  p.on('error', () => {
    children.delete(p);
    if (res.destroyed || res.writableEnded) return;
    if (res.headersSent) res.end();
    else json(res, 503, { error: 'stream unavailable' });
  });
  p.once('spawn', () => {
    res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Cache-Control': 'no-store',
    });
    p.stdout.pipe(res);
  });
  p.on('exit', () => {
    children.delete(p);
    res.end();
  });
}

// Only an unfinished response owns camera work. A normal keep-alive request
// can finish reading its request body long before the picture is ready.
// Call release() once the response no longer needs the signal.
function responseSignal(res) {
  const client = new AbortController();
  const abort = () => client.abort();
  res.once('close', abort);
  if (res.destroyed) abort();
  return { signal: client.signal, release: () => res.off('close', abort) };
}

// A same-target retry looks for two matching pictures for at most this long.
const CONFIRM_MS = 1500;

// Go to an absolute pan/tilt (or a saved shot) in one travel move, wait for the picture to settle and
// answer with a snapshot. Headers: X-GJ-Pan, X-GJ-Tilt, X-GJ-Settled.
async function goto(req, res) {
  const b = await readBody(req);
  let tp, tt, crop;
  if (b?.shot !== undefined) {
    const n = Number(b.shot);
    if (!Number.isInteger(n) || n < 1 || n > MAX_SHOTS)
      return json(res, 400, { error: `shot is 1 to ${MAX_SHOTS}` });
    const s = getShots()[n - 1];
    if (!s) return json(res, 404, { error: `shot ${n} is empty` });
    [tp, tt, crop] = [s.pan, s.tilt, media.parseCrop(s.crop)];
  } else {
    [tp, tt] = [b?.pan, b?.tilt];
    if (!Number.isFinite(tp) || !Number.isFinite(tt))
      return json(res, 400, {
        error: 'finite numeric pan and tilt (or shot) needed',
      });
  }
  if (b.crop !== undefined) {
    crop = media.parseCrop(b.crop);
    if (!crop)
      return json(res, 400, { error: 'crop is [x, y, w, h] as fractions' });
  }
  // An absolute trip is planned from the shared estimate. One that omits a
  // move (open ticket, untracked or unacknowledged step) would aim wrong and
  // could take that stale estimate as proof of arrival (Q1527, Q1528).
  const unusable = aimUnusable();
  if (unusable) return json(res, 409, { error: unusable });
  const width = media.clampWidth(b.width, 1280);
  const lim = (v, lo, hi) =>
    Math.max(lo ?? -Infinity, Math.min(hi ?? Infinity, v));
  tp = lim(tp, aim.panMin, aim.panMax);
  tt = lim(tt, aim.tiltMin, aim.tiltMax);
  const cur = { pan: aim.pan ?? 0, tilt: aim.tilt ?? 0 };
  const dx = clamp(tp - cur.pan, 480),
    dy = clamp(tt - cur.tilt, 190);
  const ms = travelMs(dx, dy);
  let pose = { pan: cur.pan + dx, tilt: cur.tilt + dy };
  // The aim record must be able to hold the endpoint: check before the motor
  // moves or the pending target is retired, never after (Q1532).
  if (!isPose(pose))
    return json(res, 400, {
      error: 'the target is outside the range the aim record can hold',
    });
  // One signal covers settling, the final picture and its conversion: a
  // requester who leaves stops all of them. An unconfirmed trip keeps its full
  // movement guard either way.
  const { signal, release } = responseSignal(res);
  try {
    let owner;
    if (dx || dy) {
      owner = await dispatchMove(dx, dy, 100, ms);
      // A peer can rename the spot (re-center or Find limits) or correct the
      // estimate while the camera acknowledges the step. The camera took the
      // displacement, so commit it from the record as it is now, the way a
      // tracked trip does (Q1530).
      pose = { pan: (aim.pan ?? 0) + dx, tilt: (aim.tilt ?? 0) + dy };
      if (!isPose(pose)) {
        // The step happened but its endpoint cannot be recorded.
        const next = { ...aim, poseUnknown: true };
        for (const k of ['unconfirmedArrival', 'pan', 'tilt']) delete next[k];
        commitAim(next);
        return json(res, 409, {
          error: 'the shared position changed during the move; it is unknown',
        });
      }
      // The endpoint is only an estimate until two previews match. A restart
      // must recover both facts from the same movement receipt.
      setAim({ ...aim, ...pose }, { ...pose, motion: owner.motion });
    } else checkMovement();
    const revision = aim.revision;
    const dispatch = lastDispatch;
    const sameOrigin = () =>
      aim.revision === revision && lastDispatch === dispatch;
    let settled = true;
    // Repeating a goto whose arrival was never confirmed moves nothing, so
    // the earlier timeout still stands until two pictures match here. Any
    // other no-move goto has nothing to wait for (Q1526).
    if (owner || samePose(aim.unconfirmedArrival, pose)) {
      settled = await media.waitSettled(owner ? ms : CONFIRM_MS, {
        signal,
        startMs: owner ? undefined : 0,
      });
      if (settled && sameOrigin()) finishMovement(owner);
    }
    signal.throwIfAborted();
    const jpg = await media.reshapeJpeg(
      await camera.snapshot('p0', { signal }),
      { crop, width, signal },
    );
    signal.throwIfAborted();
    // A peer can re-center without moving, even during the final snapshot.
    settled = settled && sameOrigin();
    if (settled && samePose(aim.unconfirmedArrival, pose)) clearArrival();
    respondGoto(res, jpg, pose, settled);
  } finally {
    release();
  }
}
function respondGoto(res, jpg, pose, settled) {
  res.writeHead(200, {
    'Content-Type': 'image/jpeg',
    'Cache-Control': 'no-store',
    'X-GJ-Pan': String(pose.pan),
    'X-GJ-Tilt': String(pose.tilt),
    'X-GJ-Settled': settled ? '1' : '0',
    'Access-Control-Expose-Headers':
      'X-GJ-Pan, X-GJ-Tilt, X-GJ-Settled, Content-Length',
  });
  res.end(jpg);
}

// POST /api/clip (MP4) and POST /api/listen (WAV or M4A): record from the camera and send the file.
async function capture(req, res, isClip) {
  const b = await readBody(req);
  const seconds = Number(b.seconds);
  if (!Number.isFinite(seconds) || seconds < 1 || seconds > 30)
    return json(res, 400, { error: 'seconds is 1 to 30' });
  const secs = Math.round(seconds * 10) / 10;
  let job, type, ext;
  if (isClip) {
    job = media.clip(secs, media.clampWidth(b.width, 640), b.audio === true);
    [type, ext] = ['video/mp4', 'mp4'];
  } else {
    const m4a = b.format === 'm4a';
    if (b.format !== undefined && !['wav', 'm4a'].includes(b.format))
      return json(res, 400, { error: "format is 'wav' or 'm4a'" });
    job = media.listen(secs, m4a ? 'm4a' : 'wav');
    [type, ext] = [m4a ? 'audio/mp4' : 'audio/wav', m4a ? 'm4a' : 'wav'];
  }
  res.on('close', () => job.cancel());
  const file = await job.done;
  try {
    const body = readFileSync(file);
    res.writeHead(200, {
      'Content-Type': type,
      'Content-Length': body.length,
      'Content-Disposition': `attachment; filename="ghostjack-${isClip ? 'clip' : 'audio'}.${ext}"`,
      'Cache-Control': 'no-store',
    });
    res.end(body);
  } finally {
    media.removeCapture(file);
  }
}

// POST /api/play: a raw audio body through the same queue, chime, normalizer and limiter as say.
async function play(req, res) {
  if (!/^audio\//i.test(req.headers['content-type'] || ''))
    return json(res, 415, { error: 'Content-Type audio/* needed' });
  const url = new URL(req.url, 'http://x');
  const flag = (k, d) => {
    const v = url.searchParams.get(k);
    return v === null ? d : !['0', 'false', 'no'].includes(v);
  };
  const body = await readRaw(req, 2 * 1024 * 1024);
  if (!body.length) return json(res, 400, { error: 'audio body needed' });
  const slot = reserveSaySlot();
  if (!slot) return json(res, 429, { error: 'ten says a minute' });
  let dec;
  try {
    dec = await speech.decodeUpload(body);
  } catch (e) {
    saySlots.delete(slot);
    throw e;
  }
  const level = speech.capLevel(url.searchParams.get('level')),
    chime = flag('chime', true),
    chimeLevel = speech.chimeFor(level);
  return json(res, 202, {
    level,
    chimeLevel: chime ? chimeLevel : null,
    seconds: dec.seconds,
    ...speech.say({
      file: dec.file,
      level,
      chime,
      chimeLevel,
      band: flag('band', true),
    }),
  });
}

// POST /api/ask: say a question with choices, listen, transcribe, answer. See src/ask.mjs.
async function ask(req, res) {
  const b = await readBody(req);
  const clean = (t) =>
    String(t ?? '')
      .replace(/\s+/g, ' ')
      .trim();
  const question = clean(b.question);
  const choices = Array.isArray(b.choices) ? b.choices.map(clean) : [];
  if (!question) return json(res, 400, { error: 'question needed' });
  if (choices.length < 2 || choices.length > 4 || choices.some((c) => !c))
    return json(res, 400, { error: 'choices: 2 to 4 short texts' });
  if (question.length + choices.join('').length > 280)
    return json(res, 400, { error: 'question and choices are too long' });
  const voice = b.voice ? String(b.voice) : '';
  if (voice && !(await speech.voices()).includes(voice))
    return json(res, 400, { error: 'unknown voice' });
  if (asker.pending()) return json(res, 409, { error: 'another ask is open' });
  if (!reserveSaySlot()) return json(res, 429, { error: 'ten says a minute' });
  const listen = Math.max(1, Math.min(15, Number(b.listen) || 6));
  const a = asker.ask({
    question,
    choices,
    other: b.other === true,
    listen,
    voice,
    level: speech.capLevel(b.level),
    rate: 140,
  });
  return json(res, 202, { id: a.id, status: a.status });
}

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.ico': 'image/vnd.microsoft.icon',
};
function serveStatic(req, res, pathname) {
  const rel = normalize(pathname === '/' ? '/index.html' : pathname).replace(
    /^(\.\.[/\\])+/,
    '',
  );
  const file = join(WEB, rel);
  if (!file.startsWith(WEB) || !existsSync(file) || !TYPES[extname(file)]) {
    res.writeHead(404);
    return res.end('Not found');
  }
  res.writeHead(200, { 'Content-Type': TYPES[extname(file)] });
  res.end(readFileSync(file));
}

let captureRootReady = false;
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  cors(req, res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }
  try {
    if (!url.pathname.startsWith('/api/'))
      return serveStatic(req, res, url.pathname);
    if (!captureRootReady)
      return json(res, 503, { error: 'capture root is starting' });
    if (url.pathname === '/api/hello')
      return json(res, 200, { name: 'ghostjack-bridge', ok: true });
    if (!authorized(req)) return json(res, 401, { error: 'token needed' });
    const route = `${req.method} ${url.pathname}`;
    if (route === 'GET /api/status') {
      const client = new AbortController();
      res.once('close', () => client.abort());
      const status = await camera.status({ signal: client.signal });
      if (res.destroyed) return;
      return json(res, 200, status);
    }
    if (route === 'GET /api/snapshot-pose') {
      const q = url.searchParams;
      const matches =
        q.get('pan') === String(aim.pan ?? 0) &&
        q.get('tilt') === String(aim.tilt ?? 0);
      return json(res, 200, matches ? snapshotPose() : null);
    }
    if (route === 'GET /api/snapshot.jpg') {
      const q = url.searchParams;
      const { signal, release } = responseSignal(res);
      const stamp = snapshotPose();
      try {
        const jpg = await camera.snapshot(q.get('profile') || 'p0', {
          signal,
        });
        if (res.destroyed || res.writableEnded) return;
        const crop = media.parseCrop(
          (q.get('crop') || '').split(',').map(Number),
        );
        // The old behavior stays: a crop alone is scaled to 1280 wide; no crop and no width is untouched.
        const width = q.has('width')
          ? media.clampWidth(q.get('width'), 1280)
          : crop
            ? 1280
            : 0;
        const image = await media.reshapeJpeg(jpg, { crop, width, signal });
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(200, {
          'Content-Type': 'image/jpeg',
          'Cache-Control': 'no-store',
          ...(stamp &&
            stamp === snapshotPose() && { 'X-GJ-Snapshot-Pose': stamp }),
        });
        return res.end(image);
      } finally {
        release();
      }
    }
    if (route === 'POST /api/goto') return await goto(req, res);
    if (route === 'POST /api/clip' || route === 'POST /api/listen')
      return await capture(req, res, route.endsWith('clip'));
    if (route === 'POST /api/play') return await play(req, res);
    if (route === 'POST /api/ask') return await ask(req, res);
    if (route === 'GET /api/ask/pending') {
      const a = asker.pending();
      return json(res, 200, a ? asker.view(a) : { id: null });
    }
    const km = /^(GET|POST) \/api\/ask\/([0-9a-f]{12})(\/answer)?$/.exec(route);
    if (km) {
      const a = asker.get(km[2]);
      if (!a) return json(res, 404, { error: 'no such ask' });
      if (km[1] === 'GET' && !km[3]) return json(res, 200, asker.view(a));
      if (km[1] === 'POST' && km[3]) {
        const b = await readBody(req);
        try {
          return json(res, 200, asker.answer(km[2], b.choice, b.text));
        } catch (e) {
          if (e.code === 409)
            return json(res, 409, {
              error: e.message,
              status: e.questionStatus,
            });
          throw e;
        }
      }
    }
    if (route === 'POST /api/move') {
      const b = await readObjectBody(req);
      const dx = clamp(b.dx, 20),
        dy = clamp(b.dy, 20),
        speed = Math.max(1, clamp(b.speed ?? 100, 100));
      if (!dx && !dy) return json(res, 400, { error: 'dx or dy needed' });
      if (b.attempt !== undefined && !reserveTravel(b.attempt))
        return json(res, 409, { error: 'move attempt already closed' });
      await dispatchMove(
        dx,
        dy,
        speed,
        1000,
        undefined,
        b.attempt,
        b.trackAim === true,
      );
      // `untracked` counts dispatches without a ticket, so Find limits can
      // bind its measured center to its own last step (Q1531).
      const receipt = {
        ok: true,
        dx,
        dy,
        speed,
        untracked: aim.untracked,
        ...movementReceipt(b, { dx, dy }),
      };
      if (travelReplies.has(b.attempt)) travelReplies.set(b.attempt, receipt);
      return json(res, 200, receipt);
    }
    if (route === 'POST /api/travel') {
      const b = await readObjectBody(req);
      const dx = clamp(b.dx, 480),
        dy = clamp(b.dy, 190);
      if (!dx && !dy) return json(res, 400, { error: 'dx or dy needed' });
      if (
        b.trackAim === true &&
        b.origin !== undefined &&
        ![b.origin?.pan, b.origin?.tilt].every(
          (v) => Number.isSafeInteger(v) && Math.abs(v) <= 100000,
        )
      )
        return json(res, 400, {
          error: 'origin needs small integer pan and tilt',
        });
      if (b.attempt !== undefined && !reserveTravel(b.attempt))
        return json(res, 409, { error: 'travel attempt already closed' });
      const ms = travelMs(dx, dy);
      const travelId = randomBytes(6).toString('hex');
      // A survey's relative step is valid only at the origin it planned from.
      // Keep this check and the motor dispatch in the same synchronous turn.
      if (b.expectedAim !== undefined) {
        const expected = b.expectedAim;
        if (
          expected?.revision !== aim.revision ||
          (expected.boot !== undefined && expected.boot !== AIM_BOOT) ||
          expected.issued !== aim.issued ||
          aim.evictedUnmeasured ||
          aim.unmeasured.length ||
          !Array.isArray(expected.accountedMoves) ||
          aim.openMoves.some((id) => !expected.accountedMoves.includes(id))
        )
          return json(res, 409, { error: 'the shared position changed' });
      }
      await dispatchMove(
        dx,
        dy,
        100,
        ms,
        travelId,
        b.attempt,
        b.trackAim === true,
      );
      const receipt = {
        ok: true,
        dx,
        dy,
        ms,
        travelId,
        untracked: aim.untracked,
        ...movementReceipt(b, { dx, dy }, true),
      };
      if (travelReplies.has(b.attempt)) travelReplies.set(b.attempt, receipt);
      return json(res, 200, receipt);
    }
    // Moves and trips share one attempt space. A null receipt is definitive
    // only with not-dispatched; unknown means the camera may have moved.
    if (
      route === 'POST /api/travel/reconcile' ||
      route === 'POST /api/move/reconcile'
    ) {
      const { attempt } = await readBody(req);
      reserveTravel(attempt);
      checkMovement();
      const receipt = travelReplies.get(attempt) ?? journaled(attempt) ?? null;
      const outcome = receipt
        ? 'accepted'
        : uncertainDispatches.has(attempt)
          ? 'unknown'
          : 'not-dispatched';
      return json(res, 200, { outcome, receipt });
    }
    if (route === 'POST /api/travel/done') {
      const { travelId } = await readObjectBody(req);
      if (travelId && movement?.travelId === travelId) {
        finishMovement(movement);
        clearArrival(); // An observed arrival ends any older uncertainty.
      }
      return json(res, 200, { ok: true });
    }
    if (route === 'GET /api/shots') return json(res, 200, getShots());
    if (route === 'POST /api/shots') {
      const list = await readBody(req);
      getShots(); // Only replace a readable list, checked after the body arrived.
      return json(res, 200, writeShots(list));
    }
    if (route === 'POST /api/shots/abandon')
      return json(res, 200, abandonWrite((await readBody(req))?.write));
    const shotSlot = /^POST \/api\/shots\/([^/]+)(\/frame)?$/.exec(route);
    if (shotSlot) {
      const write = url.searchParams.get('write');
      if (write !== null && !WRITE_ID.test(write))
        return json(res, 400, { error: 'write must be a short id' });
      const stamp = url.searchParams.get('stamp');
      // Older pages send a stamp on the plain slot route. Honor it there
      // too, but always require it on the frame route (Q1578).
      if ((shotSlot[2] || stamp !== null) && (!stamp || stamp.length > 128))
        return json(res, 400, { error: 'stamp must be a short pose stamp' });
      const shot = await readBody(req);
      // Check and apply in one synchronous step after the body is complete.
      if (write !== null && abandonedWrites.has(write))
        return json(res, 409, { error: 'the page abandoned this save' });
      // A frame-backed write names the capture it saves. Apply it only while
      // the settled pose still has that stamp at the shot's coordinates: a
      // peer may have moved since the page checked (Q1570).
      if (
        stamp !== null &&
        (!Number.isFinite(shot?.pan) || !Number.isFinite(shot?.tilt))
      )
        return json(res, 400, {
          error: 'stamped shots need numeric pan and tilt',
        });
      if (
        stamp !== null &&
        (snapshotPose() !== stamp ||
          shot.pan !== (aim.pan ?? 0) ||
          shot.tilt !== (aim.tilt ?? 0))
      )
        return json(res, 412, {
          error:
            'the view changed; take a fresh Snapshot before saving this view',
          reason: 'stale-frame',
        });
      const list = setShot(Number(shotSlot[1]), shot);
      if (write !== null) remember(appliedWrites, write);
      return json(res, 200, list);
    }
    if (route === 'POST /api/night') {
      const b = await readObjectBody(req);
      if (!['night', 'auto'].includes(b.mode))
        return json(res, 400, { error: "mode is 'night' or 'auto'" });
      return json(res, 200, { mode: await camera.setNight(b.mode) });
    }
    if (route === 'GET /api/info') return json(res, 200, await camera.info());
    // Read-only probe of the camera's own "get" messages (names from its web
    // page's script), for finding out what it can do. Identifiers, addresses
    // and secrets are masked before anything leaves the bridge.
    if (route === 'GET /api/probe') {
      const name = url.searchParams.get('name') || '';
      if (!PROBE_NAMES.has(name))
        return json(res, 400, {
          error: `name is one of: ${[...PROBE_NAMES].join(', ')}`,
        });
      const msg = await camera.raw(name);
      return json(res, 200, { name, data: redact(msg) });
    }
    if (route === 'POST /api/image') {
      const b = await readBody(req);
      const p = {};
      // Number(null) and Number('') are 0: a null would zero the setting.
      for (const k of ['brightness', 'contrast', 'saturation', 'sharpness']) {
        if (b[k] === undefined) continue;
        if (!isSetting(b[k]))
          return json(res, 400, { error: `${k} must be a number` });
        p[k] = b[k];
      }
      if (!Object.keys(p).length)
        return json(res, 400, {
          error: 'brightness, contrast, saturation or sharpness needed',
        });
      return json(res, 200, await camera.setImage(p));
    }
    if (route === 'POST /api/mic') {
      const b = await readBody(req);
      if (!isSetting(b.level))
        return json(res, 400, { error: 'level 0-100 needed' });
      return json(res, 200, { level: await camera.setMic(b.level) });
    }
    if (route === 'POST /api/clock')
      return json(res, 200, await camera.setClock());
    if (route === 'GET /api/voices')
      return json(res, 200, { voices: await speech.voices() });
    if (route === 'POST /api/say') {
      const b = await readBody(req);
      const text = String(b.text ?? '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!text) return json(res, 400, { error: 'text needed' });
      if (text.length > 300)
        return json(res, 400, { error: 'text is 300 characters at most' });
      const voice = b.voice ? String(b.voice) : '';
      if (voice && !(await speech.voices()).includes(voice))
        return json(res, 400, { error: 'unknown voice' });
      // Charge the allowance only once the request is valid (Q1176).
      if (!reserveSaySlot())
        return json(res, 429, { error: 'ten says a minute' });
      const level = speech.capLevel(b.level),
        chimeLevel = speech.chimeFor(level, b.chimeLevel);
      const rate = Math.max(
        90,
        Math.min(220, Math.round(Number(b.rate ?? 140) || 140)),
      );
      return json(res, 202, {
        level,
        chimeLevel: b.chime === false ? null : chimeLevel,
        ...speech.say({
          text,
          voice,
          level,
          rate,
          chime: b.chime !== false,
          chimeLevel,
        }),
      });
    }
    const sm = /^GET \/api\/say\/([0-9a-f]{12})$/.exec(route);
    if (sm) {
      const j = speech.sayStatus(sm[1]);
      return j ? json(res, 200, j) : json(res, 404, { error: 'no such say' });
    }
    if (route === 'GET /api/stream')
      return await stream(
        req,
        res,
        url.searchParams.get('profile') === 'p1' ? 'p1' : 'p0',
      );
    if (route === 'GET /api/aim')
      return json(res, 200, { ...aimView(aim), trip: activeTrip() });
    if (route === 'POST /api/aim') {
      try {
        return json(res, 200, aimView(setAim(await readObjectBody(req))));
      } catch (e) {
        if (e.code === 409) return json(res, 409, aimView(aim));
        if (e.code === 400) return json(res, 400, { error: e.message });
        throw e;
      }
    }
    if (route === 'GET /api/record') return json(res, 200, rec.state());
    if (route === 'POST /api/record/start')
      return json(res, 426, {
        error: 'update the page to start an ID-scoped recording',
      });
    if (
      route === 'POST /api/record/scoped/start' ||
      route === 'POST /api/record/reconcile'
    ) {
      const { attempt } = await readBody(req);
      const reconcile = route.endsWith('/reconcile');
      if (
        (reconcile || attempt !== undefined) &&
        (typeof attempt !== 'string' || !WRITE_ID.test(attempt))
      )
        return json(res, 400, { error: 'invalid recording attempt' });
      if (reconcile) return json(res, 200, { clip: rec.reconcile(attempt) });
      try {
        return json(res, 202, await rec.start(attempt));
      } catch (e) {
        if (e.code === 409) return json(res, 409, { error: e.message });
        throw e;
      }
    }
    const stopRecord = /^POST \/api\/record\/([0-9a-f]{12})\/stop$/.exec(route);
    if (stopRecord || route === 'POST /api/record/stop') {
      try {
        const id = stopRecord?.[1] ?? (await readBody(req))?.id;
        if (typeof id !== 'string' || !/^[0-9a-f]{12}$/.test(id))
          return json(res, 400, { error: 'recording id needed' });
        return json(res, 200, await rec.stop(id));
      } catch (e) {
        if (e.code === 404) return json(res, 404, { error: e.message });
        throw e;
      }
    }
    const rm = /^(GET|DELETE) \/api\/record\/([0-9a-f]{12})$/.exec(route);
    if (rm) {
      const r = rec.get(rm[2]);
      if (!r) return json(res, 404, { error: 'no such recording' });
      if (rm[1] === 'DELETE') {
        if (rec.remove(rm[2]) === null)
          return json(res, 409, { error: 'still recording' });
        return json(res, 200, { ok: true });
      }
      if (r.status !== 'ready')
        return json(res, r.status === 'recording' ? 409 : 404, rec.view(r));
      const d = new Date(r.started),
        z = (n) => String(n).padStart(2, '0');
      const name = `ghostjack-${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}.mp4`;
      const download = createReadStream(r.file);
      res.once('close', () => download.destroy());
      download.on('error', (error) => {
        if (res.destroyed) return;
        if (res.headersSent) return res.destroy();
        if (error.code === 'ENOENT')
          return json(res, 404, { error: 'recording file missing' });
        json(res, 500, { error: 'could not read recording' });
      });
      download.once('open', () => {
        res.writeHead(200, {
          'Content-Type': 'video/mp4',
          'Content-Length': r.bytes,
          'X-Recording-Capped': String(r.capped),
          'Content-Disposition': `attachment; filename="${name}"`,
          'Cache-Control': 'no-store',
        });
        download.pipe(res);
      });
      return;
    }
    json(res, 404, { error: 'no such route' });
  } catch (e) {
    if (res.destroyed) return;
    if (!res.headersSent)
      json(
        res,
        [400, 404, 409, 413, 415, 429, 503, 504].includes(e.code)
          ? e.code
          : 502,
        {
          error: String(e.message || e).slice(0, 200),
        },
      );
    else res.end();
  }
});

let stopping = false;
let releaseCaptureRoot;
async function stop() {
  if (stopping) return;
  stopping = true;
  server.close();
  server.closeAllConnections();
  for (const p of children) p.kill('SIGKILL');
  const results = await Promise.allSettled([
    rec.cleanup(),
    media.cleanup(),
    camera.shutdown(),
  ]);
  if (
    releaseCaptureRoot &&
    Object.values(aim.moveTimers).some((timer) => timer.graceGiven)
  ) {
    try {
      persistAim(aim, true);
    } catch (e) {
      console.error(
        `could not save remaining ticket grace (${e.code ?? 'error'})`,
      );
      process.exit(1);
    }
  }
  releaseCaptureRoot?.();
  process.exit(results.some((result) => result.status === 'rejected') ? 1 : 0);
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

server.listen(PORT, HOST, async () => {
  try {
    releaseCaptureRoot = await ownCaptureRoot();
    // A refused duplicate must not recover, persist or expire the live owner's
    // tickets, pending movement guard or dispatch journal.
    recoverAim();
    if (aim.openMoves.length) commitAim(aim);
    recoverMovementGuard();
    recoverDispatches();
    await camera.initialize?.();
  } catch (error) {
    if (stopping) return; // Shutdown is reaping the interrupted fixture encoder.
    console.error(`cannot own capture root: ${error.message}`);
    process.exit(1);
  }
  rec.sweep();
  media.sweep?.();
  captureRootReady = true;
  console.log(`Ghost Jack bridge on http://${HOST}:${PORT}`);
});
