// Ghost Jack control page (Glassmouth's voice in the status text): talks to the local bridge (docs/bridge.md). No camera images are bundled.
import * as snd from './sound.js';
import { foley } from './foley.js';
import * as glass from './glass.js';
import * as live from './live.js';
import { netpath } from './netpath.js';
import * as tape from './tape.js';
import { cleanShotName, MAX_SHOTS, validSavedShots } from './saved-shots.js';
import { createRecorder } from './record.js';
import * as lim from './limits.js';
import * as sph from './sphere.js';
import {
  legacyPictures,
  writePictureSlot,
  readPictureSlot,
  reservePictureOrder,
  serializePictureWrite,
  withBrowserWriteLock,
  deferredPictureEdit,
  deferPictureEdit,
} from './shot-pics.js';

const $ = (id) => document.getElementById(id);
const store = {
  get: (k, d) => {
    try {
      return localStorage.getItem(k) ?? d;
    } catch {
      return d;
    }
  },
  set: (k, v) => {
    try {
      localStorage.setItem(k, v);
    } catch {
      /* private window */
    }
  },
  remove: (k) => {
    try {
      localStorage.removeItem(k);
    } catch {
      /* private window */
    }
  },
  keys: (prefix) => {
    const found = [];
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k?.startsWith(prefix)) found.push(k);
      }
    } catch {
      /* private window */
    }
    return found;
  },
};
const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
$('addr').value = store.get(
  'bridge',
  /^(localhost|127\.0\.0\.1)$/.test(location.hostname) &&
    location.protocol.startsWith('http')
    ? location.origin
    : 'http://localhost:8787',
);
$('token').value = store.get('token', '');

// Theme: dark is the default; the choice is remembered.
function setTheme(t) {
  document.documentElement.dataset.theme = t;
  $('theme').setAttribute('aria-pressed', String(t === 'light'));
  $('theme').textContent = t === 'light' ? 'Dark theme' : 'Light theme';
  store.set('gm-theme', t);
}
setTheme(store.get('gm-theme', 'dark'));
$('theme').onclick = () =>
  setTheme(
    document.documentElement.dataset.theme === 'light' ? 'dark' : 'light',
  );

// Sound (both off by default).
$('sfx').checked = snd.state.sfx;
$('music').checked = snd.state.music;
$('sfx').onchange = () => snd.setSfx($('sfx').checked);
$('music').onchange = () => snd.setMusic($('music').checked);
$('voice').checked = snd.state.voice;
$('voice').onchange = () => {
  snd.setVoice($('voice').checked);
  if ($('voice').checked) setStatus(glass.line('jackIn'));
};
document.addEventListener(
  'click',
  (e) => {
    if (e.target.closest('button')) snd.sfx.blip();
  },
  true,
);
// Music was on last time: it can only start after a click.
if (snd.state.music)
  document.addEventListener('click', () => snd.setMusic(true), { once: true });

let lost = false,
  base = '',
  bridgeRequest = null,
  poseRequest = null, // the last selected connection owns late trip acknowledgments
  token = '',
  connected = null, // the Jack-in whose handshake succeeded
  autoSnapTimer = 0,
  stillsTimer = 0,
  crop = null,
  lastMove = 0;
// A reply belongs to its bridge's pose across Jack-ins. An unread response
// cannot leave a new connection free to move or capture at the old estimate.
const moveReplyPending = (request) => !!request?.pose?.moveReplies?.size;
const aimSessionReady = () =>
  connected && bridgeRequest?.ready && !bridgeRequest.trip;
const aimReady = () => aimSessionReady() && !moveReplyPending(bridgeRequest);
// During an aim outage, a peer's cached observation can supersede this
// page's last bridge read, including when the peer cleared all tickets.
const knownUnmeasured = (state) =>
  (state?.cachedWarnings
    ? state.cachedWarnings.sharedUnmeasured
    : state?.sharedAim?.unmeasured) ?? [];
// A ticket number is unique only within its issuing boot. A restored
// journal can prove that an open ticket survived into another run.
function matchesAim(move, shared) {
  const owner = shared?.openAttempts?.[move.ticket];
  return owner === undefined
    ? move.boot === shared?.boot
    : move.attempt === owner;
}
// A bridge that supplies neither identity can accept a live legacy nudge,
// but its ticket counter alone cannot authorize replay after a reread.
function canReplayMove(move, shared) {
  return (
    (!move.ticket ||
      shared.boot !== undefined ||
      shared.openAttempts?.[move.ticket] !== undefined) &&
    matchesAim(move, shared)
  );
}
// Strip scan steps the bridge still lists as unmeasured, whichever tab or
// device sent them, less any this page has since measured and not yet
// settled (Q1460).
const sharedUnmeasured = (state) =>
  knownUnmeasured(state).filter(
    (ticket) =>
      !state.moves.some(
        (move) =>
          !move.unverified &&
          move.ticket === ticket &&
          (state.cachedWarnings
            ? !!move.boot && move.boot === state.cachedWarnings.warningBoot
            : matchesAim(move, state.sharedAim)),
      ),
  );
// A peer's ordinary nudge has moved the camera, but shared coordinates
// still omit its displacement until the sender settles the ticket.
const hasPeerMove = (state) =>
  state.sharedAim?.openMoves?.some(
    (ticket) =>
      !state.moves.some(
        (move) =>
          !move.unverified &&
          move.ticket === ticket &&
          matchesAim(move, state.sharedAim),
      ),
  );
const peerMoveReason =
  'Another move is awaiting settlement. Retry All shots after it settles.';
// A Strip scan step moved the camera by an amount no picture has measured.
const stripUnmeasured = (state) =>
  !!(
    state?.stripSteps.length ||
    (state?.cachedWarnings
      ? state.cachedWarnings.evictedUnmeasured
      : state?.sharedAim?.evictedUnmeasured) ||
    sharedUnmeasured(state).length
  );
// Find limits and Strip scan both need pictures to establish where the neck is.
const awaitingMoveOrigin = (request) =>
  request?.pose?.moves.some((move) => move.unverified);
const positionUnknown = (state) =>
  !!(state?.findInterrupted || state?.poseObservation?.unknown);
const poseLost = (request) =>
  !!(
    positionUnknown(request?.pose) ||
    receiptProblem(request?.pose) ||
    stripUnmeasured(request?.pose) ||
    awaitingMoveOrigin(request)
  );
const controls = [
  'live',
  'sound',
  'stills',
  'rec',
  'zoom',
  'zoomReset',
  'night',
  'infoLoad',
];
const pads = [...document.querySelectorAll('.pad button')];

let statusOwner;
const findSavedStatus = Symbol('saved range');
// Every write to the status line, and every survey write, is counted. A
// finished task compares these to tell whether a newer line has taken over
// since it last wrote, or since it was armed (Q1456, Q1458).
let statusWrites = 0,
  surveyStatusWrites = 0;
function setStatus(t, bad, owner) {
  statusOwner = owner;
  statusWrites++;
  if (typeof owner === 'symbol' && owner.description === 'survey')
    surveyStatusWrites++;
  $('status').textContent = t;
  if (bad) snd.sfx.error();
}
// Each All shots run owns its announcements with its own symbol.
const surveyOwnsStatus = () =>
  typeof statusOwner === 'symbol' && statusOwner.description === 'survey';
// A frame failure that must not replace a survey result or a newer line in
// the status gets its own notice instead (Q1423).
function setFrameNotice(message = '') {
  $('frameNotice').textContent = message;
  $('frameNotice').hidden = !message;
  if (message) snd.sfx.error();
}
function setConnectionState(state, first = false) {
  setLiveNotice();
  setFrameNotice();
  const on = state === 'connected';
  const offline = state === 'disconnected';
  // A job this connection was following keeps going without it: its last
  // reading is history now, not news (Q1310).
  if (!on && connected?.sayJob) $('sayStatus').textContent = pausedSay;
  connected = on ? bridgeRequest : null;
  const label = on ? 'Jacked in' : offline ? 'Flatline' : 'Connecting';
  if (!on) clearRig();
  for (const id of controls) $(id).disabled = !on;
  syncZoomPan();
  if (on) {
    // Reconciliation may have waited since restoreSay read the tab receipt.
    connected.sayJob = pendingSays.get(connected.sayIdentity);
    if (connected.sayJob) resumeSay(connected, true);
    else {
      const verdict = sayOutcomes.get(connected.sayPlace);
      if (verdict) {
        $('sayStatus').textContent = verdict.line;
        sayOutcomes.delete(connected.sayPlace);
      }
    }
  }
  $('sayGo').textContent = 'Speak';
  $('sayGo').disabled = !on || !!connected.sayJob;
  $('jackOut').disabled = offline;
  renderKeys();
  clearTimeout(stillsTimer);
  if (on && Number($('stills').value))
    stillsTimer = setTimeout(stillsTick, 1500, connected);
  // Flatlined: whatever was last on screen stays, drained to grayscale.
  $('stage').classList.toggle('flat', !on);
  if (on) $('lastBar').hidden = true;
  for (const id of [
    's-brightness',
    's-contrast',
    's-saturation',
    's-sharpness',
    's-mic',
    'clock',
  ])
    $(id).disabled = !on;
  $('uplinkState').textContent = label;
  $('uplinkState').classList.toggle('on', on);
  $('uplinkState').setAttribute(
    'aria-label',
    `Connection: ${label.toLowerCase()}. Open the Uplink tab`,
  );
  $('demoText').hidden = !offline;
  if (on) loadVoices(connected);
  $('demo').hidden = !offline;
  $('light').classList.toggle('on', on);
  $('hConn').textContent = label.toUpperCase();
  if (offline) {
    detachRecorder();
    hideAsk();
    discardDrag();
    leaveAimSession();
    closeGrid();
    clearTimeout(bridgeRequest?.aimSaveTimer);
    bridgeRequest?.handshake.abort();
    bridgeRequest?.line.abort();
    if (bridgeRequest && !bridgeRequest.ready)
      $('pose').textContent = 'Aim unavailable';
    bridgeRequest?.snapshotController.abort();
    bridgeRequest?.aimController?.abort();
    bridgeRequest?.shotsController?.abort();
    clearTimeout(bridgeRequest?.shotsRetryTimer);
    if (bridgeRequest) delete bridgeRequest.poseFrame;
    bridgeRequest = null;
    $('shotCacheNotice').hidden = true;
    $('shotsLoadStatus').hidden = true;
    // Accepted moves cannot be stopped by dropping the line. Keep their
    // displacement, but release the target ring and moving label immediately.
    // The scene's own trip animation outlives the aim state: end it always.
    scene?.arrive();
    aim = null;
    scene?.setMoving(false);
    // Render only: an idle tab's stale estimate must not overwrite the
    // bridge record another tab left behind (Q1203).
    if (poseRequest?.ready) showPose(false, false);
    closeName();
    displayedShot = null;
    $('shotSave').disabled = $('shotDl').disabled = true;
    showLastFrame();
    clearTimeout(autoSnapTimer);
    autoSnapTimer = 0;
    autoSnapArmed = null;
    $('shot').disabled = true;
    stopLive();
    setEye('Nobody');
  }
  updateAimControls();
  if (first) {
    snd.sfx.powerUp();
    if (!reduced) {
      const h = document.querySelector('h1');
      h.style.animation = 'none';
      void h.offsetWidth;
      h.style.animation = '';
    }
  }
}
// A fetch that fails outright (TypeError) means the browser blocked it or nothing answered: say so.
const BLOCKED =
  'the browser could not reach the bridge (is it running? from a public page, allow "local network access" for this site)';
const cameraFetch = (request, path, opts) =>
  bridgeFetch(request.address, request.credential, path, opts);
const api = (path, opts) => bridgeFetch(base, token, path, opts);
async function bridgeFetch(address, credential, path, opts = {}) {
  try {
    return await fetch(address + path, {
      ...opts,
      headers: {
        Authorization: `Bearer ${credential}`,
        'Content-Type': 'application/json',
        ...opts.headers,
      },
    });
  } catch (e) {
    throw e instanceof TypeError ? new Error(BLOCKED, { cause: e }) : e;
  }
}
// Bound headers and JSON together. Only the winning read reaches its caller.
// `via` pins the address and token of one Jack-in instead of the current ones.
class BridgeTimeout extends Error {}
async function bridgeJson(path, options, timeoutMs = 5000, via) {
  const controller = new AbortController();
  let timer;
  async function read() {
    const opts = { ...options, signal: controller.signal };
    const response = await (via
      ? bridgeFetch(via.address, via.credential, path, opts)
      : api(path, opts));
    const body = await response.json();
    if (!response.ok)
      throw Object.assign(new Error(body.error), {
        status: response.status,
        ...(typeof body.reason === 'string' && { reason: body.reason }),
      });
    return body;
  }
  try {
    return await Promise.race([
      read(),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new BridgeTimeout('the bridge did not answer in time')),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
const net = netpath($('radar'), reduced);
// Hello is answered by the bridge itself, so a short probe is enough.
const HELLO_TIMEOUT_MS = 5000;
// src/camera.mjs bounds the entire status operation at 120 s. Allow another
// 5 s for the bridge round trip, including reading the response body.
const STATUS_TIMEOUT_MS = 125_000;
// One handshake read (hello or status): headers and body share one deadline,
// and a Forget or a newer Jack-in abandons it at once (Q1248).
const handshakeRead = (request, read, timeoutMs) =>
  ownedRead(request.handshake.signal, read, timeoutMs);
// A read owned by one signal: headers and body share one deadline, and the
// owner's abort (or the deadline) closes the response, even mid-body.
async function ownedRead(owner, read, timeoutMs) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  if (owner.aborted) throw new Error('this Jack-in was superseded');
  owner.addEventListener('abort', stop, { once: true });
  let timer;
  try {
    return await Promise.race([
      read(controller.signal),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new BridgeTimeout('the bridge did not answer in time')),
          Math.max(0, timeoutMs),
        );
        controller.signal.addEventListener(
          'abort',
          () => reject(new Error('this Jack-in was superseded')),
          { once: true },
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
    owner.removeEventListener('abort', stop);
    controller.abort();
  }
}
// A JSON read on a jacked-in line (the infrared poll, speech job status):
// Jack out or a newer Jack-in closes it, and so does its deadline (Q1280).
const lineJson = (request, path, timeoutMs, opts) =>
  ownedRead(
    opts?.signal ?? request.line.signal,
    async (signal) => {
      const r = await cameraFetch(request, path, { ...opts, signal });
      const body = await r.json();
      if (!r.ok)
        throw Object.assign(new Error(body.error), { status: r.status });
      return body;
    },
    timeoutMs,
  );

// A response belongs to a view only while the bridge still proves its own
// capture stamp at that position. Coordinates alone miss an out-and-back move.
async function snapshotPoseStatus(request, stamp, view, current, signal) {
  if (request !== bridgeRequest || !current()) return 'changed';
  if (!stamp) return 'unavailable';
  try {
    const proof = await lineJson(
      request,
      `/api/snapshot-pose?pan=${view.pan}&tilt=${view.tilt}`,
      5000,
      { signal },
    );
    return proof === stamp && request === bridgeRequest && current()
      ? 'matched'
      : 'changed';
  } catch {
    return 'unavailable';
  }
}

// Only a saved-session restore waits for the bridge's capture admission.
// Keep the original request's address, cancellation signal and total deadline.
const SAVED_STARTUP_MS = 15_000;
class StartupTimeout extends Error {}
async function readHello(request, retryStartup) {
  const deadline = performance.now() + SAVED_STARTUP_MS;
  for (;;) {
    const left = deadline - performance.now();
    if (left <= 0) throw new StartupTimeout();
    const { response, hello } = await handshakeRead(
      request,
      async (signal) => {
        const response = await fetch(request.address + '/api/hello', {
          signal,
        });
        return { response, hello: await response.json() };
      },
      Math.min(left, HELLO_TIMEOUT_MS),
    );
    if (response.ok && hello?.ok) return;
    if (
      !retryStartup ||
      response.status !== 503 ||
      hello?.error !== 'capture root is starting'
    )
      throw new Error('not a camera bridge');
    const remaining = deadline - performance.now();
    await pauseUntilAbort(Math.min(500, remaining), request.handshake.signal);
    if (remaining <= 500) throw new StartupTimeout();
  }
}

async function connect(e, retryStartup = false) {
  e?.preventDefault();
  // A pending Jack-in has no working connection yet, so a resubmission
  // inherits whether the sequence began from one (Q1283).
  const first = connected ? false : (bridgeRequest?.first ?? true);
  hideAsk();
  closeGrid();
  closeName();
  shots = Array(MAX_SHOTS).fill(null);
  shotPics = {};
  setting = false;
  atSlot = 0;
  // Only the remote write is debounced. The previous bridge keeps its cache.
  clearTimeout(bridgeRequest?.aimSaveTimer);
  leaveAimSession();
  pan = tilt = 0;
  aim = null;
  // End the previous bridge's trip ring and tether, whatever the aim state.
  scene?.arrive();
  scene?.setMoving(false);
  detachRecorder();
  // Reconnecting to the same address also supersedes its previous reload.
  bridgeRequest?.handshake.abort();
  bridgeRequest?.line.abort();
  bridgeRequest?.snapshotController.abort();
  bridgeRequest?.aimController?.abort();
  bridgeRequest?.shotsController?.abort();
  clearTimeout(bridgeRequest?.shotsRetryTimer);
  $('shotsLoadStatus').hidden = true;
  $('shotCacheNotice').hidden = true;
  const request = {
    first, // no working connection before this Jack-in sequence
    ready: false, // movement needs a trusted pose for this bridge
    snapshotReady: false,
    shotsReady: false,
    initialSnapshotPending: true,
    snapshotController: new AbortController(),
    handshake: new AbortController(), // hello and status reads (Q1248)
    line: new AbortController(), // reads after the handshake (Q1280)
    slotEdits: [],
    blocked: {},
    strikes: { l: 0, r: 0, u: 0, d: 0 },
  };
  bridgeRequest = poseRequest = request;
  for (const job of pendingSays.values()) {
    if (job.id) followInactiveSay(job);
  }
  setConnectionState('pending');
  showPose(true);
  stopLive();
  clearDisplayedShot();
  // `connected` stays null until the handshake ends, so a restore that began
  // before this Jack-in could refill the stage it just cleared, and the first
  // capture would then update only the cache (Q1343).
  lastFrameRestore++;
  clearTimeout(autoSnapTimer);
  autoSnapTimer = 0;
  autoSnapArmed = null;
  const current = () => request === bridgeRequest;
  $('shot').disabled = true;
  base = $('addr').value.trim().replace(/\/+$/, '');
  restoreLocalAim(request);
  token = $('token').value.trim();
  // This Jack-in's own line: its retries never borrow a later one (Q1247).
  request.address = base;
  request.credential = token;
  $('sayStatus').textContent = quietLine;
  store.set('bridge', base);
  store.set('token', token);
  setStatus('Jacking in...');
  // This Jack-in's own overlay: an older attempt cannot end it (Q1248).
  request.net = net.start();
  let ok = false;
  try {
    try {
      await readHello(request, retryStartup);
      if (!current()) return;
    } catch (err) {
      if (!current()) return;
      setConnectionState('disconnected');
      $('demo').hidden = false;
      if (err instanceof StartupTimeout)
        return setStatus(
          'The bridge is still starting. Jack in again when it is ready. Demo shown.',
          true,
        );
      return setStatus(
        `${glass.line('jackFail')} Nothing answered at that address, or the browser blocked it (public pages need "local network access" allowed). Demo shown.`,
        true,
      );
    }
    try {
      const { r, s } = await handshakeRead(
        request,
        async (signal) => {
          const r = await api('/api/status', { signal });
          return { r, s: r.status === 401 ? null : await r.json() };
        },
        STATUS_TIMEOUT_MS,
      );
      if (!current()) return;
      if (r.status === 401) {
        setConnectionState('disconnected');
        return setStatus('Wrong token. The ICE held.', true);
      }
      if (!r.ok) throw new Error(s.error);
      if (typeof s?.night !== 'string' || typeof s.inNightVision !== 'boolean')
        throw new Error('the bridge returned an invalid camera status');
      await restoreSay(request);
      if (!current()) return;
      const attempt = request.pose.travelUnconfirmed;
      if (attempt) {
        // Fence a late POST and wait for the physical guard before restoring
        // aim. A receipt supplies the accepted (possibly clamped) displacement.
        const result = await bridgeJson('/api/travel/reconcile', {
          method: 'POST',
          body: JSON.stringify({ attempt }),
        });
        if (!current()) return;
        if (
          !result ||
          result.outcome === 'unknown' ||
          !Object.hasOwn(result, 'receipt')
        )
          throw new Error('the bridge could not confirm this travel attempt');
        const { receipt } = result;
        if (
          receipt &&
          !(Number.isFinite(receipt.dx) && Number.isFinite(receipt.dy))
        )
          throw new Error('the bridge could not confirm this travel attempt');
        delete request.pose.travelUnconfirmed;
        if (receipt) acceptMovement(request, { ...receipt, attempt });
        else cachePose(request.pose);
      }
      // A live POST owns its ID and fences the controls. It can lose its
      // reply during any wait here, so scan again before handoff (Q1285).
      let checkedNudge = false;
      for (;;) {
        const nudge = [...request.pose.pendingMoves].find((id) => {
          const flight = movesInFlight.get(id);
          return !flight || flight.checking;
        });
        if (nudge === undefined) break;
        const flight = movesInFlight.get(nudge);
        if (flight) {
          // Let the old ask consume its receipt or give up its ID (Q1277).
          await flight.settled;
          if (!current()) return;
          continue;
        }
        const receipt = await reconcileMove(nudge, 3, () =>
          current() ? request : null,
        );
        if (!current()) return;
        const stripStep = closeMove(request.pose, nudge, receipt);
        if (receipt && !stripStep)
          acceptMovement(request, { ...receipt, attempt: nudge });
        checkedNudge = true;
      }
      // From here this Jack-in owns any older nudge on its pose (Q1277).
      request.movesChecked = true;
      ok = true;
      setConnectionState('connected', first);
      if (first && tabNow() === 'uplink') selectTab('rig');
      $('night').checked = s.night === 'night';
      showNight(s.night);
      setIR(s.inNightVision);
      setStatus(
        `${attempt ? 'Travel checked. Verify the camera aim. ' : ''}${checkedNudge ? 'Nudge checked. ' : ''}${lost ? 'Back in sight. ' : ''}${first ? glass.line('jackIn') : 'Jacked in.'} Night vision: ${s.night}${s.inNightVision ? ' (infrared on now)' : ''}.`,
      );
      lost = false;
      attachRecorder();
      loadInfo(request, false);
      loadAim(request, current).then(async () => {
        if (!current()) return;
        request.ready = request.pose.trusted;
        if (request.ready) {
          Object.assign(request.pose, { pan, tilt, limits, lens });
          await cachePose(request.pose);
          if (!current()) return;
        }
        request.snapshotReady = true;
        showPose(true, false);
        // Recover only this page's interrupted changes; a fresh read is read-only.
        if (
          request.pose.moves.length ||
          request.pose.reset ||
          request.pose.pendingLens
        )
          saveAim();
        updateAimControls();
        $('shot').disabled = moveReplyPending(request);
        renderKeys();
        showLimitsInfo();
        scheduleInitialSnapshot();
      });
      loadShotPics();
      loadShots(request);
    } catch (err) {
      if (!current()) return;
      setConnectionState('disconnected');
      lost = true;
      if (request.pose.travelUnconfirmed || request.pose.pendingMoves.size)
        $('pose').textContent = 'Position unknown';
      setStatus(
        request.pose.travelUnconfirmed
          ? err.status === 404
            ? 'Travel unconfirmed. Update the bridge, then Jack in to check the move.'
            : `Travel unconfirmed: ${err.message}. Jack in again when the bridge is ready.`
          : request.pose.pendingMoves.size
            ? err.bridgeStatus === 404
              ? 'Nudge unconfirmed. Position unknown. Update the bridge, then Jack in to check the move.'
              : 'Nudge unconfirmed. Position unknown. Jack in again when the bridge is ready.'
            : `Lost the angle. The rig did not answer: ${err.message}`,
        true,
      );
    }
  } finally {
    foley.clack();
    await net.end(ok, request.net);
  }
}
// Who has the eye: You while this page is watching live, Nobody otherwise (agents come with the voice relay).
let eyeWho = 'Nobody';
function setEye(who) {
  if (who === eyeWho) return;
  eyeWho = who;
  $('eyeText').textContent =
    who === 'Nobody'
      ? 'Nobody has the eye'
      : `${who} ${who === 'You' ? 'have' : 'has'} the eye`;
  $('eye').classList.toggle('has', who !== 'Nobody');
  snd.sfx.relay();
  $('eye').classList.remove('flip');
  void $('eye').offsetWidth;
  $('eye').classList.add('flip');
}
const showNight = (m) => {
  $('hNight').textContent = m === 'night' ? 'NV IR ON' : 'NV AUTO';
  if (m === 'night') setIR(true);
  else setTimeout(pollIR, 3000, connected); // ask this camera what it chose
};
// Is the picture infrared right now? The camera says so in its status;
// automatic mode switches on its own, so it is asked again every 20 s.
var ir = false;
function setIR(on) {
  ir = !!on;
  updateTint();
}
// Live video follows the camera's current state. A camera still on stage
// keeps the infrared flag bound when its bytes arrived: a later poll cannot
// tint (or untint) a picture that was taken the other way (Q1459).
function updateTint() {
  const still = !liveOn && !$('snap').hidden;
  const flag = still ? (displayedIR ?? ir) : ir;
  $('stage').classList.toggle('ir', flag);
}
// One poll at a time per connection, each bounded through its body (Q1280).
const IR_POLL_TIMEOUT_MS = 15_000;
async function pollIR(request = connected) {
  if (!request || request !== connected || request.irPolling) return;
  request.irPolling = true;
  try {
    const status = await lineJson(request, '/api/status', IR_POLL_TIMEOUT_MS);
    if (request === connected) {
      setIR(status.inNightVision);
      if (request.shotAimStale) refreshShotAim(request);
    }
  } catch {
    /* next time */
  } finally {
    request.irPolling = false;
  }
}
setInterval(pollIR, 20000);

// HUD clock (local time of this computer). The same tick keeps a visible
// last-known-frame caption's age current while no new picture arrives (Q1332).
setInterval(() => {
  $('hClock').textContent = new Date().toLocaleTimeString([], {
    hour12: false,
  });
  noteFrameClock();
  if (!$('lastBar').hidden) showLastAge();
}, 1000);

const RECALL_FRAME_TIMEOUT_MS = 30_000;
// Any other camera snapshot, cropped or not: request and body together.
const SNAPSHOT_TIMEOUT_MS = 30_000;
const snapshotAlt = 'Latest camera snapshot';
const offlineFrameAlt = 'Last known camera frame, shown while not connected';
const pendingFrameAlt =
  'Previous camera frame, shown while the arrival frame loads';
let displayedShot = null;
let displayedCrop = null;
// Tape records from before crops were kept have no crop field. Their framing
// is unknown, so box zoom needs a fresh camera frame (Q1493).
let displayedCropKnown = true;
const legacyFramingLine =
  'This saved snapshot predates zoom records, so its framing is unknown. Take a fresh frame to box zoom.';
// Image metadata is independent of the live camera capture and its age caption.
let displayedIR = null;
// A camera picture has an identity even when its cached timestamp is missing
// or unusable. Tape and an empty stage have no camera capture (Q1337).
// Its `forget` is the Forget generation it belongs to: the stored record's for
// a restore (Q1357), or the one current when a live capture was asked for,
// since Jack out keeps that same capture on stage without decoding the record
// again (Q1365). While offline, a newer Forget in any tab clears the picture.
let displayedCamera = null;
// Capture proofs belong to the actual in-memory still, never its persisted
// last-frame record. A decoded restore must obtain a new camera proof.
const cameraPoseFrames = new WeakMap();
// A still is shown before its pose is filed (Q1563). Its filing, while the
// bounded lookup is out, so SET can wait for that still's own proof.
const cameraPoseFilings = new WeakMap();
// Keep a rollback observation across a failed Jack-in and restore of the same
// capture. A different capture can have the same wall time (Q1356, Q1370).
let lostAgeCapture = null;
// Earliest believable capture time (2020-01-01 UTC) and how far ahead of this
// computer's clock a capture may sit (at most one HUD tick).
const FRAME_TIME_FLOOR = Date.UTC(2020, 0, 1);
const FRAME_TIME_SKEW_MS = 1000;
function usableFrameTime(at, now = Date.now()) {
  return (
    typeof at === 'number' &&
    Number.isFinite(at) &&
    at >= FRAME_TIME_FLOOR &&
    at <= now + FRAME_TIME_SKEW_MS
  );
}
function labelLastFrame(state, description) {
  $('snap').alt = description;
  $('frameState').textContent = state;
  showLastAge();
  $('lastBar').hidden = false;
}
// Checked every HUD tick, caption shown or not, so a rollback while connected
// is still remembered when the caption appears later.
function noteFrameClock(now = Date.now()) {
  if (displayedCamera && !usableFrameTime(displayedCamera.at, now))
    lostAgeCapture = displayedCamera;
}
function setDisplayedCamera(capture) {
  displayedCamera = capture;
  displayedIR = capture?.ir ?? null;
  updateTint();
  if (
    capture &&
    lostAgeCapture &&
    (capture.id !== lostAgeCapture.id ||
      capture.data !== lostAgeCapture.data ||
      capture.at !== lostAgeCapture.at ||
      capture.forget !== lostAgeCapture.forget)
  )
    lostAgeCapture = null;
}
function showLastAge() {
  if (!displayedCamera) return;
  const now = Date.now();
  noteFrameClock(now);
  const age = lostAgeCapture
    ? '(age unknown)'
    : `(${ago(now - displayedCamera.at)})`;
  if ($('lastAge').textContent !== age) $('lastAge').textContent = age;
}
function clearDisplayedShot() {
  discardDrag();
  displayedCrop = null;
  displayedCropKnown = true;
  setDisplayedCamera(null);
  const snap = $('snap');
  if (snap.dataset.url) URL.revokeObjectURL(snap.dataset.url);
  delete snap.dataset.url;
  snap.removeAttribute('src');
  snap.alt = '';
  snap.hidden = true;
  displayedShot = null;
  $('shotSave').disabled = $('shotDl').disabled = true;
  $('lastBar').hidden = true;
  $('placeholder').removeAttribute('hidden');
  updateTint();
}
function showImage(
  blob,
  description,
  sourceCrop,
  capture = null,
  imageIR = capture?.ir,
  cropKnown = true,
) {
  // A camera frame that lands while a box selection is held waits for the
  // pointer to lift, so the box keeps the picture it was drawn on (Q1490).
  // Tape and other sources still replace the stage and end the selection.
  if (drag && capture) {
    drag.deferred = {
      show: [blob, description, sourceCrop, capture, imageIR],
      generation: displayGeneration,
      request: bridgeRequest,
    };
    return;
  }
  discardDrag();
  displayedCrop = sourceCrop ?? null;
  displayedCropKnown = cropKnown;
  setDisplayedCamera(capture);
  displayedIR = typeof imageIR === 'boolean' ? imageIR : null;
  $('lastBar').hidden = true;
  const src = URL.createObjectURL(blob);
  const old = $('snap').dataset.url;
  if (old) URL.revokeObjectURL(old);
  $('snap').alt = description;
  $('snap').src = src;
  $('snap').dataset.url = src;
  $('snap').hidden = false;
  $('placeholder').setAttribute('hidden', '');
  $('video').hidden = true;
  displayedShot = blob;
  $('shotSave').disabled = $('shotDl').disabled = false;
  updateTint();
}
let displayGeneration = 0; // a newer snapshot or Tape View supersedes older pictures
let tapeViewGeneration = 0; // the display generation of the latest Tape View (Q1491)
// Declared before the first restore at startup reads them (Q1341).
let lastFrameGeneration = 0; // Forget invalidates every pending frame write.
let lastFrameRestore = 0; // a newer restore attempt supersedes an older one
// Capture order: a strictly rising millisecond stamp taken when a picture is
// asked for. Writes to shot slots and the sphere carry it, so a slow decode of
// an older picture cannot overwrite a newer one (Q757). A backward clock
// correction can put this stamp ahead of wall time; takenAt keeps the display
// time separately. Thumbnail request order is reserved across tabs separately.
let captureClock = 0;
const captureStamp = () =>
  (captureClock = Math.max(Date.now(), captureClock + 1));
function shotCapture() {
  return {
    cap: captureStamp(),
    takenAt: Date.now(),
    order: reservePictureOrder(picsKey()),
  };
}
// A scan taking the camera voids every snapshot already in flight (Q750).
let scanGeneration = 0;
// Each connection owes its own first frame once its aim is ready.
// A settled refresh that a scan kept from running stays owed on its
// connection until a current full-frame attempt can run (Q1454).
function scheduleInitialSnapshot() {
  const request = bridgeRequest;
  const owed = request?.owedRefresh;
  const signal = request?.snapshotController?.signal;
  if (
    !connected ||
    !request?.snapshotReady ||
    !(request.initialSnapshotPending || owed) ||
    request.initialSnapshotSignal === signal ||
    (owed && owed.signal === signal) ||
    request.scanActive ||
    request.trip ||
    !$('grid').hidden ||
    liveOn
  )
    return;
  // An early nudge's settled refresh also satisfies the initial obligation.
  // Keep its later deadline when aim loading or live view finishes (Q742).
  // An owed refresh keeps the status generation it was armed with (Q1458),
  // the stage permission and display generation that authorized it, so a
  // Tape View since then keeps the stage (Q1464), and an arrival's bounded
  // read with its stale-picture handling (Q1465).
  // A timer whose controller a recall or zoom renewed can no longer capture:
  // it does not count as the pending frame (Q1489).
  if (autoSnapTimer && !autoSnapSignal?.aborted) return;
  if (!owed) {
    scheduleSnapshot(300, true, $('snap').hidden);
    return;
  }
  request.arrivalRefreshSignal = owed.afterArrival ? signal : null;
  scheduleSnapshot(
    300,
    true,
    owed.showOnStage,
    owed.surveyWrites,
    owed.generation,
  );
}
// auto: a quiet refresh (after jacking in or a move while not live): no voice
// line or shutter sound, just a fresh frame.
// Results distinguish a current failed attempt (which Stills should retry)
// from a usable capture and from an attempt superseded by another display.
async function snapshot(
  auto = false,
  showOnStage = true,
  { afterArrival = false, armedSurveyWrites } = {},
) {
  const request = bridgeRequest;
  if (!request?.snapshotReady || moveReplyPending(request)) return;
  const { signal } = request.snapshotController;
  if (request.initialSnapshotPending) request.initialSnapshotSignal = signal;
  if (request.owedRefresh) request.owedRefresh.signal = signal;
  clearTimeout(autoSnapTimer);
  autoSnapTimer = 0;
  stopLive();
  // A queued capture may still owe the cache a frame after Tape takes the stage.
  const generation = showOnStage ? ++displayGeneration : null;
  // A startup frame owed behind a survey never replaces its result, nor any
  // newer line that replaced that result before this frame finished (Q1423).
  // Neither does the settled refresh an earlier nudge still owes: it updates
  // the frame and caches but leaves a survey's line in place (Q1441).
  // A survey that announced anything after this refresh was armed also
  // keeps its line, and any newer line that replaced it (Q1458).
  const behindSurvey = () =>
    auto &&
    ((request.initialSnapshotPending && request.initialSnapshotBehindSurvey) ||
      surveyOwnsStatus() ||
      (armedSurveyWrites !== undefined &&
        armedSurveyWrites !== surveyStatusWrites));
  // A frame asked for while a nudge is still traveling may be shown, but it
  // cannot supply a preset, and the settled refresh stays owed (Q1232).
  const settleLeft = nudgeSettling(request);
  const settling = settleLeft > 0;
  if (settling)
    scheduleSnapshot(
      settleLeft + 300,
      true,
      showOnStage,
      armedSurveyWrites ?? surveyStatusWrites,
    );
  else delete request.arrivalRefreshSignal;
  // A settled automatic refresh stays owed while its read is out: a scan
  // that takes the camera now owes it again after release (Q1463).
  const attempt =
    auto && !settling
      ? (request.refreshAttempt = {
          signal,
          surveyWrites: armedSurveyWrites ?? surveyStatusWrites,
          showOnStage,
          generation: generation ?? displayGeneration,
          afterArrival,
        })
      : null;
  const scanAt = scanGeneration;
  const capture = shotCapture();
  const { cap } = capture;
  const capturePose =
    settling || request.pose.nudges?.size ? null : settledPose();
  const capturePosition = { pan, tilt };
  const captureView = poseKey({ pan, tilt, crop });
  const poseGeneration = request.poseGeneration;
  // Transit snapshots may be displayed, but cannot claim a settled pose for
  // thumbnails or sphere paint (Q854). Any later movement still voids them.
  const hasCurrentView = () =>
    captureView === poseKey({ pan, tilt, crop }) &&
    (poseGeneration === request.poseGeneration ||
      request.refusedPoseGenerations?.has(poseGeneration));
  // Carry this capture's issue-time identity through every asynchronous
  // decode, including the independent slot and sphere validations (Q1048).
  const captureCurrent = () =>
    !signal.aborted &&
    request === bridgeRequest &&
    scanAt === scanGeneration &&
    hasCurrentView();
  const poseCurrent = () =>
    captureCurrent() && capturePose && capturePose === settledPose();
  const isCurrent = () =>
    request === bridgeRequest &&
    generation === displayGeneration &&
    !liveOn &&
    hasCurrentView();
  if (!auto && isCurrent()) {
    setStatus(glass.line('snapshot'));
    setTimeout(foley.shutter, 450);
  }
  // Until the arrival frame lands, the picture on stage shows the previous
  // view. Say so; the owned read replaces it on success (Q1328).
  if (afterArrival && isCurrent() && displayedCamera && !$('snap').hidden)
    labelLastFrame('Refreshing', pendingFrameAlt);
  const sourceCrop = crop;
  const q = sourceCrop
    ? `?crop=${sourceCrop.map((n) => n.toFixed(4)).join(',')}`
    : '';
  const frameOrderPromise = reserveFrameOrder();
  // The Forget generation this capture belongs to, for Jack out (Q1365).
  const captureForget = forgetGeneration();
  try {
    const readFrame = async (readSignal) => {
      const r = await api('/api/snapshot.jpg' + q, { signal: readSignal });
      if (!r.ok) throw new Error((await r.json()).error);
      return {
        blob: await r.blob(),
        stamp: r.headers.get('X-GJ-Snapshot-Pose'),
      };
    };
    // Headers and body share one deadline, so a held or partial JPEG cannot
    // stall Stills: the timeout keeps the last good picture and the next tick
    // retries. Jack out or a newer capture still closes it at once (Q1492).
    const { blob, stamp } = await ownedRead(
      signal,
      readFrame,
      afterArrival ? RECALL_FRAME_TIMEOUT_MS : SNAPSHOT_TIMEOUT_MS,
    );
    // This frame's own infrared state, bound when it arrived: a poll during
    // the decode below cannot relabel it (Q1426, Q1443).
    const seenIr = ir;
    if (request !== bridgeRequest) return;
    // A scan took the camera while this was in flight: it may have moved
    // since, so keep the frame out of shot slots, the sphere, the last
    // known frame and the status line (Q750).
    if (scanAt !== scanGeneration) return false;
    if (!blob.size) throw new Error('empty snapshot response');
    // A nonempty response can still be corrupt. Validate before changing the
    // display, Save/Download target, thumbnails, sphere or last known frame.
    const bitmap = await createImageBitmap(blob);
    bitmap.close();
    if (!captureCurrent()) return false;
    capture.ir = seenIr;
    const frame = {
      at: capture.takenAt,
      id: crypto.getRandomValues(new Uint32Array(4)).join('-'),
      forget: captureForget,
      // The displayed still is tinted by its own flag, not the latest poll.
      ir: seenIr,
    };
    rememberFrame(blob, scanAt, request, frameOrderPromise, cap, frame);
    // A peer can dispatch while the JPEG or its thumbnail is decoding.
    // An unavailable proof leaves this image usable as an ordinary still.
    const checkPose = async () => {
      const status = await snapshotPoseStatus(
        request,
        stamp,
        capturePosition,
        poseCurrent,
        signal,
      );
      // A replacement with an unverified pose cannot leave an older frame
      // available to SET as if it described the displayed view (Q1562).
      if (status !== 'matched' && request.poseFrame?.cap <= cap)
        delete request.poseFrame;
      return status;
    };
    // Only the filing waits for that proof. A slow lookup must not hold
    // back the picture or the next still (Q1563). SET on this still waits
    // for this filing, never an older frame's proof (Q1562).
    const filing = Promise.resolve(
      filePose(blob, request, capture, {
        frame,
        stamp,
        pose: capturePose,
        crop: sourceCrop,
        poseCurrent,
        checkPose,
      }),
    );
    cameraPoseFilings.set(frame, filing);
    const filed = () => {
      if (cameraPoseFilings.get(frame) === filing)
        cameraPoseFilings.delete(frame);
    };
    filing.then(filed, filed);
    // A valid background frame can update its caches while Live or Tape owns
    // the display. Only the current display owner may show it or report success.
    if (!captureCurrent() || !isCurrent()) return false;
    showImage(blob, snapshotAlt, sourceCrop, frame);
    setFrameNotice();
    if (!(
      behindSurvey() ||
      (auto && statusOwner === findSavedStatus) ||
      (auto && request.initialSnapshotPending && sphereWanted)
    ))
      setStatus(
        auto
          ? 'Fresh frame.'
          : crop
            ? 'Hold that frame. Zoomed snapshot taken.'
            : 'Hold that frame. Snapshot taken.',
      );
    return { current: true, captured: true };
  } catch (e) {
    if (signal.aborted || !isCurrent() || scanAt !== scanGeneration)
      return false;
    // A newer snapshot that fails also inherits an older recall's pending
    // picture, which no read will replace now (Q1327).
    if (
      (afterArrival || $('snap').alt === pendingFrameAlt) &&
      displayedCamera &&
      !$('snap').hidden
    )
      labelLastFrame(
        'Stale',
        'Previous camera frame, shown after a failed refresh',
      );
    const failure = afterArrival
      ? `Arrived. Frame refresh failed: ${e.message}`
      : `Lost the angle. Snapshot failed: ${e.message}`;
    // Behind a survey result, both failures stay visible (Q1423).
    if (behindSurvey())
      setFrameNotice(
        `${request.initialSnapshotPending ? 'First frame' : 'Frame refresh'} failed: ${surveyErrorDetail(e.message)}.`,
      );
    else setStatus(failure, true);
    foley.staticBurst();
    return { current: true, captured: false };
  } finally {
    if (attempt && request.refreshAttempt === attempt)
      delete request.refreshAttempt;
    // A superseding zoom still owes the first capture if it aborted this one.
    if (!signal.aborted) {
      // A settled attempt ran: the refresh a scan held back is paid (Q1454).
      if (!settling) delete request.owedRefresh;
      request.initialSnapshotPending = false;
      delete request.initialSnapshotBehindSurvey;
      // A refused nudge may re-arm this obligation after a fenced capture
      // finishes. Its completed signal must no longer look in flight.
      if (request.initialSnapshotSignal === signal)
        delete request.initialSnapshotSignal;
    }
  }
}

// File a displayed or background still under its settled pose (shot
// thumbnails, the sphere and the frame Set saves) once the bridge confirms
// that pose. Each step compares capture stamps, so a newer capture that is
// verified first still wins (Q1563).
async function filePose(
  blob,
  request,
  capture,
  { frame, stamp, pose, crop, poseCurrent, checkPose },
) {
  const status = await checkPose();
  if (status === 'changed') return status;
  const { cap } = capture;
  // Keep the displayed still's own proof even if a later scan retires
  // the latest-pose cache. SET will recheck that exact capture's stamp.
  const poseFrame = { blob, ...capture, pose, stamp };
  // An outage keeps only the still's own candidate for an explicit SET retry.
  // Nothing can publish it under a pose until a check actually matches.
  if (stamp) cameraPoseFrames.set(frame, poseFrame);
  if (status === 'unavailable') return status;
  // Tape and live can take the stage while this camera capture is in flight.
  if (!request.poseFrame || cap > request.poseFrame.cap)
    request.poseFrame = poseFrame;
  rememberPose(
    blob,
    request,
    capture,
    poseCurrent,
    async () => (await checkPose()) === 'matched',
  );
  if (!crop) paintBlob(blob, request, poseCurrent, cap);
  return status;
}

const LIVE_START_TIMEOUT_MS = 20000;
let liveOn = false,
  liveHandle = null,
  liveLoop = null,
  liveStartTimer = 0,
  liveFirstFrameCancel = null,
  liveToken = 0, // a new Go live or a stop cancels a start that is still waiting
  liveStart = null; // aborts the cross-origin stream request of that start (Q1229)
let projectorNext = false;
function setLiveNotice(message = '') {
  $('liveNotice').textContent = message;
  $('liveNotice').hidden = !message;
}
// Live quality: the 1080p main stream, or the small sub-stream (p1) that starts faster and runs lighter.
// Recording and snapshots always use the main stream.
let liveQ = store.get('gm-liveq', 'hd') === 'fast' ? 'fast' : 'hd';
for (const r of document.querySelectorAll('input[name="lq"]')) {
  r.checked = r.value === liveQ;
  r.onchange = () => {
    liveQ = r.value;
    store.set('gm-liveq', liveQ);
    setStatus(
      `Live quality: ${liveQ === 'fast' ? 'Fast (sub-stream)' : '1080p'}. It applies the next time you go live.`,
    );
  };
}
function stopLive() {
  clearTimeout(liveStartTimer);
  liveFirstFrameCancel?.();
  liveFirstFrameCancel = null;
  // A start still awaiting headers, the init segment or the source has no
  // handle yet. Close its request so the bridge stops streaming (Q1229).
  liveStart?.abort();
  liveStart = null;
  if (!liveOn) return;
  liveOn = false;
  scene?.setLive(false);
  liveToken++;
  liveHandle?.stop();
  liveHandle = null;
  liveLoop?.stop(0.3);
  liveLoop = null;
  const v = $('video');
  v.removeAttribute('src');
  v.load();
  v.hidden = true;
  $('live').textContent = 'Go live';
  $('live').setAttribute('aria-pressed', 'false');
  setEye('Nobody');
  scheduleInitialSnapshot();
}
// Scans use their own frames, but do not satisfy the main stage's first frame.
// Fence in-flight full captures and defer that obligation until the scan ends.
function scanTakesCamera() {
  scanGeneration++;
  const request = bridgeRequest;
  const owner = (request.scanActive = {});
  if (liveOn && $('snap').hidden) request.initialSnapshotPending = true;
  // A settled refresh still waiting on its timer is owed after the scan.
  if (autoSnapTimer && autoSnapArmed?.request === request)
    oweRefresh(request, armedPolicy(autoSnapArmed));
  // So is one whose read this scan is about to abort (Q1463).
  const attempt = request.refreshAttempt;
  if (
    attempt?.signal === request.snapshotController.signal &&
    !attempt.signal.aborted
  )
    oweRefresh(request, attempt);
  delete request.refreshAttempt;
  renewSnapshotController(request);
  clearTimeout(autoSnapTimer);
  autoSnapTimer = 0;
  stopLive();
  return owner;
}
function scanReleasesCamera(request, owner) {
  if (request.scanActive !== owner) return;
  request.scanActive = null;
  if (request === bridgeRequest) scheduleInitialSnapshot();
}
// The picture is really playing: settle the loop sound, then Glassmouth says so.
function liveStarted(me) {
  const isCurrent = () => liveOn && me === liveToken;
  if (!isCurrent()) return;
  clearTimeout(liveStartTimer);
  liveFirstFrameCancel?.();
  liveFirstFrameCancel = null;
  setTimeout(() => {
    if (!isCurrent()) return;
    // the picture's noise with nothing aimed: two frames apart, for wall detection
    const a = liveFrame();
    setTimeout(() => {
      if (!isCurrent()) return;
      const b = liveFrame();
      if (a && b) liveNoise = lim.diff(a, b);
    }, 500);
  }, 2500);
  setTimeout(() => {
    if (isCurrent()) liveLoop?.stop(1.5);
  }, 1200);
  setStatus(
    `${glass.line('liveOpen')} Sound is ${$('video').muted ? 'off' : 'on'}.`,
  );
}
async function startLive() {
  setLiveNotice();
  // Live owns the stage only while it is on. Keep a pending snapshot eligible
  // if Live stops or fails before that picture arrives (Q820), provided its
  // pose, crop and movement generation still match (Q993).
  const v = $('video'),
    me = ++liveToken;
  liveOn = true;
  // Wall strikes and the noise estimate belong to the attempt that measured
  // them: a retry starts uncalibrated with no partial strikes (Q1290).
  liveNoise = 1;
  if (bridgeRequest) bridgeRequest.strikes = { l: 0, r: 0, u: 0, d: 0 };
  scene?.setLive(true);
  v.muted = $('sound').getAttribute('aria-pressed') !== 'true';
  clearDisplayedShot();
  v.hidden = false;
  $('placeholder').setAttribute('hidden', '');
  $('live').textContent = 'Stop live';
  $('live').setAttribute('aria-pressed', 'true');
  setEye('You');
  setStatus(`${glass.line('live')} Starting in a few seconds.`);
  foley.shuffle();
  projectorNext = !projectorNext;
  setTimeout(() => {
    if (liveOn && me === liveToken)
      liveLoop = projectorNext ? foley.projector() : foley.crt();
  }, 700);
  v.onerror = () => {
    if (me !== liveToken) return;
    setStatus('Lost the angle. Live view stopped.', true);
    stopLive();
  };
  const fail = (m) => {
    if (me !== liveToken) return;
    setStatus(`Lost the angle. Live view stopped: ${m}.`, true);
    foley.staticBurst();
    stopLive();
  };
  // `playing` also fires for audio-only MP4s. Only a picture can satisfy
  // this attempt's startup deadline; Stop removes its frame observer.
  let checkFallbackFrame;
  if (v.requestVideoFrameCallback) {
    const frame = v.requestVideoFrameCallback(() => liveStarted(me));
    liveFirstFrameCancel = () => v.cancelVideoFrameCallback(frame);
  } else {
    checkFallbackFrame = () => {
      const frames = v.getVideoPlaybackQuality?.().totalVideoFrames;
      const hasPicture =
        v.videoWidth > 0 &&
        (frames === undefined ? v.currentTime > 0 : frames > 0);
      if (hasPicture) liveStarted(me);
      return hasPicture;
    };
    v.addEventListener('playing', checkFallbackFrame);
    v.addEventListener('timeupdate', checkFallbackFrame);
    liveFirstFrameCancel = () => {
      v.removeEventListener('playing', checkFallbackFrame);
      v.removeEventListener('timeupdate', checkFallbackFrame);
    };
  }
  // A decoded picture can precede the next timeupdate on either stream path.
  liveStartTimer = setTimeout(() => {
    if (me !== liveToken || checkFallbackFrame?.()) return;
    setLiveNotice('Live startup timed out. Press Go live to retry.');
    fail('startup timed out. Press Go live to retry');
  }, LIVE_START_TIMEOUT_MS);
  const url = `${base}/api/stream${liveQ === 'fast' ? '?profile=p1' : ''}`;
  // Cross-origin (the public page talking to localhost): fetch + MediaSource, because the browser can
  // block a <video src> to a private address that fetch() is allowed to reach (see live.js).
  if (live.canUse(base)) {
    const starting = (liveStart = new AbortController());
    try {
      const h = await live.start(v, url, token, fail, starting.signal);
      if (me !== liveToken) return h.stop();
      liveHandle = h;
      v.play().catch(() => fail('the browser would not start playback'));
      return;
    } catch (e) {
      if (me !== liveToken) return;
      if (!e.unsupported) {
        if (e instanceof TypeError) return fail(BLOCKED);
        return fail(e.message);
      }
      // No MSE for this stream: fall through to the plain <video src>.
    } finally {
      if (liveStart === starting) liveStart = null;
    }
  }
  v.src = `${url}${liveQ === 'fast' ? '&' : '?'}token=${encodeURIComponent(token)}`;
  v.play().catch(() => fail('the browser could not play the live view'));
}
$('live').onclick = () =>
  liveOn ? (stopLive(), setStatus(glass.line('liveStop'))) : startLive();
$('sound').onclick = () => {
  const on = $('sound').getAttribute('aria-pressed') !== 'true';
  $('sound').setAttribute('aria-pressed', String(on));
  $('sound').textContent = on ? 'Sound on' : 'Sound off';
  $('video').muted = !on;
  if (on)
    $('video')
      .play()
      .catch(() => {});
};
$('shot').onclick = () => snapshot(false);
$('shotDl').onclick = () => {
  if (displayedShot) tape.download(displayedShot, tape.stamp('jpg'));
};
$('shotSave').onclick = async () => {
  const blob = displayedShot;
  if (!blob) return;
  try {
    await tape.add({
      kind: 'image',
      blob,
      // Unknown legacy framing stays unknown in its copy (Q1493).
      ...(displayedCropKnown ? { crop: displayedCrop } : {}),
      ...(typeof displayedIR === 'boolean' ? { ir: displayedIR } : {}),
      name: tape.stamp('jpg'),
    });
    setStatus(
      `Saved to the Tape (${tape.bytes(blob.size)}). It stays in this browser.`,
    );
    renderTape();
  } catch {
    setStatus(
      'This browser would not keep it (storage is blocked). Use Download.',
      true,
    );
  }
};

// Recording: REC button, red blinking dot and timer in the video HUD, lines from Glassmouth.
const clock = (n) => `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}`;
let recorder = null;
function recoveryAction(id, action) {
  const button = $(id);
  button.hidden = !action;
  button.onclick = action ?? null;
}
function detachRecorder() {
  for (const id of ['retryRec', 'deferRec', 'confirmRec'])
    recoveryAction(id, null);
  const previous = recorder;
  recorder = null;
  if (previous) {
    previous.detach();
    $('retrieveRec').hidden = true;
    endRec();
  }
}
function attachRecorder() {
  const owner = bridgeRequest;
  const address = base;
  const credential = token;
  const current = () => owner === bridgeRequest && recorder === recording;
  function deferClip(defer) {
    defer();
    setStatus('Clip deferred. Use Retrieve clip to try again later.');
    $('rec').focus();
  }
  async function confirmDownload({ name, remove }) {
    if (
      !confirm(
        `Do you have the downloaded file ${name}? Choose OK to delete its bridge copy.`,
      )
    )
      return;
    try {
      if ((await remove()) && current())
        setStatus('Downloaded file confirmed. Bridge copy removed.');
    } catch (e) {
      if (current())
        setStatus(`Could not remove the bridge copy (${e.message}).`, true);
    }
  }
  const recording = createRecorder({
    address,
    api: (path, opts) => bridgeFetch(address, credential, path, opts),
    video: $('video'),
    isLive: () => current() && liveOn,
    on: {
      start: (mode) => {
        if (!current()) return;
        $('rec').setAttribute('aria-pressed', 'true');
        $('rec').textContent = 'Stop REC';
        $('hRec').hidden = false;
        $('hRecT').textContent = '0:00';
        foley.reel(true);
        setStatus(
          `${glass.line('recStart')} Recording ${mode === 'bridge' ? 'on the bridge (MP4)' : 'in this browser (WebM)'}. Press Stop REC when done.`,
        );
      },
      tick: (n) => {
        if (!current()) return;
        $('hRecT').textContent = clock(n);
      },
      end: ({ capped, kept, size, bridge }) => {
        renderTape(); // Saved clips belong to this browser across connections.
        if (!current()) return;
        if (!recording.active) endRec();
        const outcome = kept
          ? `Saved to the Tape (${tape.bytes(size)}), kept only in this browser.`
          : 'Download requested. Check your downloads.' +
            (bridge ? ' Verify the file before removing the bridge copy.' : '');
        setStatus(
          recording.active
            ? outcome + ' Your current recording is still running.'
            : `${glass.line(capped ? 'recCap' : 'recStop')} ${outcome}`,
        );
      },
      controls: ({ retrieve, busy, retry, defer, confirmation }) => {
        if (!current()) return;
        $('retrieveRec').hidden = !retrieve;
        $('rec').disabled = busy;
        recoveryAction('retryRec', retry);
        recoveryAction('deferRec', defer && (() => deferClip(defer)));
        recoveryAction(
          'confirmRec',
          confirmation && (() => confirmDownload(confirmation)),
        );
      },
      error: (m) => {
        if (!current()) return;
        if (!recording.active) endRec();
        setStatus(`Lost the angle. Recording: ${m}.`, true);
      },
    },
  });
  recorder = recording;
  void recording.restore({ reconnect: true });
}
function endRec() {
  foley.reel(false);
  $('rec').setAttribute('aria-pressed', 'false');
  $('rec').textContent = 'REC';
  $('hRec').hidden = true;
}
$('rec').onclick = () =>
  recorder?.active ? recorder.stop() : recorder?.start();
$('retrieveRec').onclick = () => recorder?.restore({ manual: true });

// The Tape tab: everything saved, with thumbnails, view/play, Download and Delete.
async function renderTape() {
  const list = $('tapeList');
  let items;
  try {
    items = await tape.list();
  } catch {
    $('tapeUsed').textContent = 'Storage unavailable in this browser';
    list.replaceChildren();
    return;
  }
  for (const u of list.querySelectorAll('[data-url]'))
    URL.revokeObjectURL(u.dataset.url);
  const total = items.reduce((n, i) => n + i.size, 0);
  $('tapeUsed').textContent = items.length
    ? `${items.length} saved, ${tape.bytes(total)} used`
    : 'Empty';
  $('tapeClear').disabled = !items.length;
  list.replaceChildren(
    ...items.map((it) => {
      const url = URL.createObjectURL(it.blob);
      const li = document.createElement('li');
      const media = document.createElement(
        it.kind === 'image' ? 'img' : 'video',
      );
      media.src = url;
      media.dataset.url = url;
      if (it.kind === 'image') media.alt = `Saved snapshot ${it.name}`;
      else {
        media.controls = true;
        media.preload = 'metadata';
        media.setAttribute('aria-label', `Saved recording ${it.name}`);
      }
      const box = document.createElement('div');
      const name = document.createElement('div');
      name.textContent = `${it.name} (${tape.bytes(it.size)})`;
      const row = document.createElement('div');
      row.className = 'row';
      const mk = (label, fn) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = label;
        b.onclick = fn;
        return b;
      };
      row.append(
        mk('View', () => {
          if (it.kind === 'image') {
            stopLive();
            tapeViewGeneration = ++displayGeneration;
            // Older Tape images have no IR metadata: show their original colors.
            // Older ones still have no crop field either; null means uncropped.
            const known = it.crop !== undefined;
            showImage(
              it.blob,
              `Saved Tape snapshot ${it.name}`,
              it.crop,
              null,
              it.ir === true,
              known,
            );
            if (!known) setStatus(legacyFramingLine);
          } else media.requestFullscreen?.().catch(() => media.play());
        }),
        mk('Download', () => tape.download(it.blob, it.name)),
        mk('Delete', async () => {
          await tape.remove(it.id);
          renderTape();
        }),
      );
      box.append(name, row);
      li.append(media, box);
      return li;
    }),
  );
}
$('tapeClear').onclick = async () => {
  if (!confirm('Delete every saved snapshot and recording from this browser?'))
    return;
  await tape.clear();
  renderTape();
};
renderTape();

// Estimated aim: counted from the moves sent (the camera cannot report its position). Units are steps.
let pan = +store.get('gm-pan', 0) || 0,
  tilt = +store.get('gm-tilt', 0) || 0,
  scene = null;
const sgn = (n) => (n > 0 ? '+' : '') + n;
const DEG_PER_STEP = 1.5; // illustration only
let aim = null; // while the camera is being sent to a dragged target: { p, t } in units
// The neck's measured range (units, centered on 0) once "Find limits" has run, and any wall the page ran
// into since (blocked directions). Both are estimates; Find limits again if someone turned the neck by hand.
let limits = null; // { panMin, panMax, tiltMin, tiltMax }
const PAN_DEGREES = 350; // the camera's pan travel (about), from its specification
const degPer = () =>
  limits ? PAN_DEGREES / (limits.panMax - limits.panMin) : DEG_PER_STEP;
// The lens Find limits measured: { fovH, fovV, tiltDegPerUnit } (degrees), or null. Tilt uses the measured
// degrees per unit when there are some, else the pan figure (unchecked).
let lens = null;
const degPerTilt = () => lens?.tiltDegPerUnit ?? degPer();
// How much of a wanted move fits before a wall: returns [dx, dy] (zero where blocked).
function room(dx, dy) {
  let rx = dx,
    ry = dy;
  // The measured range is only an estimate (the camera never reports where it
  // points, and it may be turned by hand or re-home after a power cycle), so
  // it doesn't clamp moves; only a wall confirmed by the picture does.
  const blocked = bridgeRequest?.blocked;
  if ((dx > 0 && blocked?.r) || (dx < 0 && blocked?.l)) rx = 0;
  if ((dy > 0 && blocked?.u) || (dy < 0 && blocked?.d)) ry = 0;
  // under 2 units is not worth a move
  return [
    Math.abs(rx) < 2 ? 0 : Math.round(rx),
    Math.abs(ry) < 2 ? 0 : Math.round(ry),
  ];
}
function updateAimControls() {
  $('recenter').disabled =
    !!bridgeRequest &&
    (!bridgeRequest.ready || moveReplyPending(bridgeRequest));
  if (bridgeRequest?.snapshotReady)
    $('shot').disabled = moveReplyPending(bridgeRequest);
  $('limitsGo').disabled = !aimReady() || finding || stripping;
  updateArrows();
}
function updateArrows() {
  for (const b of pads) {
    const [rx, ry] = room(
      Math.sign(+b.dataset.dx) * 2,
      Math.sign(+b.dataset.dy) * 2,
    );
    const wall = !connected ? false : !rx && !ry;
    const sx = Math.sign(+b.dataset.dx),
      sy = Math.sign(+b.dataset.dy);
    const near =
      connected &&
      !wall &&
      limits &&
      ((sx > 0 && pan >= limits.panMax) ||
        (sx < 0 && pan <= limits.panMin) ||
        (sy > 0 && tilt >= limits.tiltMax) ||
        (sy < 0 && tilt <= limits.tiltMin));
    b.disabled = !aimSessionReady() || wall;
    // A pending reply fences moves without blurring the keyboard user's arrow.
    b.ariaDisabled =
      !b.disabled && moveReplyPending(bridgeRequest) ? 'true' : null;
    b.classList.toggle('near-wall', !!near);
    b.title = wall
      ? 'At the wall (the picture stopped changing twice)'
      : near
        ? 'Near the estimated wall: press to try anyway'
        : '';
  }
}
// Range indicator in the Eye header: where the estimate sits between the walls.
function showRange() {
  const el = $('range');
  el.hidden = !limits;
  if (!limits) return;
  const percent = (v, lo, hi) =>
    hi > lo ? Math.max(0, Math.min(100, ((v - lo) / (hi - lo)) * 100)) : 0;
  const across = percent(pan, limits.panMin, limits.panMax);
  $('rangePan').style.setProperty('--at', `${across}%`);
  $('rangeTilt').style.setProperty(
    '--at',
    `${percent(tilt, limits.tiltMin, limits.tiltMax)}%`,
  );
  el.setAttribute(
    'aria-label',
    `Pan range about ${PAN_DEGREES} degrees, estimated. Estimated pan ${Math.round(across)} percent across.`,
  );
}
// A connection owns its reads and timers. Its bridge owns the displacements,
// including acceptances that arrive after another connection has taken over.
const bridgePoses = new Map();
// Use the same bounds as the bridge's AIM_LENS. Journal data is untrusted,
// including old or incomplete records from another version of the page.
const lensBounds = {
  fovH: [10, 170],
  fovV: [5, 120],
  tiltDegPerUnit: [0.01, 5],
};
const validLens = (value) =>
  !!value &&
  Object.entries(lensBounds).every(
    ([field, [min, max]]) =>
      Number.isFinite(value[field]) &&
      value[field] >= min &&
      value[field] <= max,
  );
const sameLens = (a, b) =>
  Object.keys(lensBounds).every((field) => a?.[field] === b?.[field]);

// The bridge can reconcile at most its last 32 open movement tickets.
const receiptLimit = 32;
function receiptProblem(state) {
  if (state?.receiptOverflow)
    return 'Position unknown. Run Find limits to measure it.';
  if (
    state?.moves.length >= receiptLimit ||
    state?.cachedMoveCount >= receiptLimit
  )
    return 'Position unknown. Jack in to reconcile the pending moves.';
  return '';
}
const aimWriter = crypto.getRandomValues(new Uint32Array(4)).join('-');
const validCachedStep = (step) =>
  typeof step?.attempt === 'string' &&
  /^[\w-]{1,64}$/.test(step.attempt) &&
  Number.isFinite(step.dx) &&
  Number.isFinite(step.dy) &&
  (step.ticket === undefined ||
    (Number.isSafeInteger(step.ticket) && step.ticket > 0));
function readCachedAim(key) {
  try {
    const record = JSON.parse(store.get(key, 'null'));
    const steps = record?.stripSteps;
    if (
      steps === undefined ||
      (Array.isArray(steps) && steps.every(validCachedStep))
    )
      return record;
  } catch {
    /* no usable copy in this browser */
  }
  return null;
}
function restoreLocalAim(request) {
  const key = `gm-aim:${base}`;
  if (!bridgePoses.has(key)) {
    const mine = readCachedAim(key);
    // Older pendingPose caches have no recoverable delta. Their coordinates
    // remain a fallback for axes missing from the shared record.
    bridgePoses.set(key, {
      key,
      aimGeneration: 0,
      // Older caches could have saved the reset zero after a failed read.
      trusted:
        mine?.trusted === true &&
        Number.isFinite(mine.pan) &&
        Number.isFinite(mine.tilt),
      pan: mine?.pan ?? 0,
      tilt: mine?.tilt ?? 0,
      limits: mine?.limits ?? null,
      lens: mine?.lens ?? null,
      sphereCalibration: mine?.sphereCalibration,
      pendingLens: mine?.pendingLens,
      provisionalWrite: mine?.provisionalWrite,
      moves: Array.isArray(mine?.moves) ? mine.moves.slice(-receiptLimit) : [],
      receiptOverflow:
        mine?.receiptOverflow ??
        (mine?.moves?.length > receiptLimit
          ? crypto.getRandomValues(new Uint32Array(4)).join('-')
          : undefined),
      reset: mine?.reset,
      rejected: mine?.rejected,
      travelUnconfirmed: mine?.travelUnconfirmed,
      pendingMoves: new Set([
        ...(Array.isArray(mine?.pendingMoves)
          ? mine.pendingMoves
          : mine?.moveUnconfirmed
            ? [mine.moveUnconfirmed] // single-ID caches from Q1227
            : []),
        // An ID a peer's overlapping write dropped from the record (Q1549).
        ...journaledMoves(key),
      ]),
      stripSteps: Array.isArray(mine?.stripSteps) ? mine.stripSteps : [],
      cachedWarnings: {
        warningBoot: mine?.warningBoot,
        sharedUnmeasured: Array.isArray(mine?.sharedUnmeasured)
          ? mine.sharedUnmeasured.filter(Number.isInteger)
          : [],
        evictedUnmeasured: evictedMark(mine),
      },
      findInterrupted: mine?.findInterrupted === true || undefined,
      poseObservation: mine?.poseObservation,
    });
    // This tab now holds the restored steps and clears them itself (Q1460).
    const state = bridgePoses.get(key);
    state.knownSteps = new Set(state.stripSteps.map((step) => step.attempt));
  }
  const state = (request.pose = bridgePoses.get(key));
  ({ pan, tilt, limits, lens } = state);
}
// Every tab in this browser shares one record per bridge address. A write
// reads, compares and stores together, including repairs from storage events.
function withAimCacheLock(state, write) {
  // Keep the in-memory estimate usable if browser storage is unavailable.
  let entered = false;
  return withBrowserWriteLock(journalPrefix(state.key), () => {
    entered = true;
    write();
  }).catch((error) => {
    if (entered) throw error;
    write();
  });
}
function cachePose(state) {
  return withAimCacheLock(state, () => writeCachedPose(state));
}
// Older tabs can still interleave writes: a tab may store a record
// built from a copy it read before a peer's newer write. Each tab watches
// the record and writes it again when a peer's write dropped a warning
// counter or an accepted move that this tab knows is newer (Q1515).
addEventListener('storage', (event) => {
  const state = event.key && bridgePoses.get(event.key);
  if (!state) return;
  if (event.newValue === null) {
    delete state.lastWarnings;
    return;
  }
  return withAimCacheLock(state, () => observeCachedPose(state));
});
function observeCachedPose(state) {
  const stored = readCachedAim(state.key);
  if (!stored) return;
  const previousProblem = receiptProblem(state);
  const previousUnknown = positionUnknown(state);
  const retired = retireCachedMoves(state, stored);
  state.cachedMoveCount = stored.moves?.length ?? 0;
  observeOverflow(state, stored);
  const warningsNow = aimWarnings(state, stored);
  if (cacheRegressed(state, stored)) writeCachedPose(state);
  else {
    const warnings = warningsNow;
    // A legacy writer can have a nudge in flight. Repair just the missing
    // observation, leaving the attempt ID for the reconnect that owns it.
    if (
      !countedWarnings(stored) &&
      countedWarnings(warnings) &&
      stored.trusted === true &&
      Number.isFinite(stored.pan) &&
      Number.isFinite(stored.tilt) &&
      (stored.warningBoot === undefined ||
        stored.warningBoot === warnings.warningBoot)
    ) {
      const repaired = { ...stored, ...warnings };
      if (!warnings.evictedUnmeasured) delete repaired.evictedUnmeasured;
      if (!warnings.warningOpenMoves) delete repaired.warningOpenMoves;
      store.set(state.key, JSON.stringify(repaired));
    } else if (
      JSON.stringify(warnings.poseObservation) !==
      JSON.stringify(stored.poseObservation)
    ) {
      // Repair only this observation: the peer's coordinates and other
      // fields may come from a newer serializer or a newer settled pose.
      const repaired = { ...stored };
      if (warnings.poseObservation)
        repaired.poseObservation = warnings.poseObservation;
      else delete repaired.poseObservation;
      store.set(state.key, JSON.stringify(repaired));
    }
  }
  if (bridgeRequest?.pose === state && bridgeRequest.ready) {
    if (bridgeRequest.aimUnknown)
      state.cachedWarnings = aimWarnings(state, readCachedAim(state.key));
    if (
      (retired ||
        bridgeRequest.aimUnknown ||
        previousUnknown !== positionUnknown(state) ||
        previousProblem !== receiptProblem(state)) &&
      !moveReplyPending(bridgeRequest)
    )
      showPoseLabel();
  }
}
const countedWarnings = (record) =>
  Number.isSafeInteger(record?.warningRevision) &&
  Number.isSafeInteger(record.warningIssued) &&
  Array.isArray(record.sharedUnmeasured);
const countedAim = (shared) =>
  Number.isSafeInteger(shared?.revision) &&
  Number.isSafeInteger(shared.issued) &&
  Array.isArray(shared.unmeasured);
// An attempt can survive a restart. A bare ticket number only names a
// movement within the boot that issued it.
const receiptIdentity = (move) =>
  move?.attempt ?? `${move?.boot ?? ''}:${move?.ticket}`;
function cacheRegressed(state, stored) {
  const shared = state.sharedAim;
  if (
    countedWarnings(stored) &&
    countedAim(shared) &&
    (shared.boot ?? null) === (stored.warningBoot ?? null) &&
    (shared.revision > stored.warningRevision ||
      (shared.revision === stored.warningRevision &&
        shared.issued > stored.warningIssued))
  )
    return true;
  if (
    stored.receiptOverflow ||
    (shared?.boot && stored.warningBoot && shared.boot !== stored.warningBoot)
  )
    return false;
  const kept = new Set(
    (Array.isArray(stored.moves) ? stored.moves : []).map(receiptIdentity),
  );
  return state.moves.some(
    (move) =>
      Number.isSafeInteger(move.ticket) &&
      move.boot === stored.warningBoot &&
      !kept.has(receiptIdentity(move)),
  );
}
// A missing receipt is conclusive only with its issuing boot, the issued
// watermark and the open list from one observation. Rebase remaining local
// displacements once, excluding any peer deltas already in its coordinates.
function retireCachedMoves(state, stored) {
  if (
    !stored?.warningBoot ||
    !countedWarnings(stored) ||
    !Array.isArray(stored.warningOpenMoves) ||
    !state.moves.length ||
    (state.sharedAim?.boot && state.sharedAim.boot !== stored.warningBoot)
  )
    return;
  const open = new Set(stored.warningOpenMoves);
  const pending = state.moves.filter(
    (move) =>
      move.boot !== stored.warningBoot ||
      !Number.isSafeInteger(move.ticket) ||
      move.ticket > stored.warningIssued ||
      open.has(move.ticket),
  );
  if (pending.length === state.moves.length) return;
  state.moves = pending;
  state.aimGeneration++;
  if (
    state.reset ||
    !Number.isFinite(stored.pan) ||
    !Number.isFinite(stored.tilt)
  )
    return true;
  const before = { pan: state.pan, tilt: state.tilt };
  const origin = movementOrigin({
    pan: stored.pan,
    tilt: stored.tilt,
    moves: stored.moves ?? [],
  });
  state.pan = origin.pan;
  state.tilt = origin.tilt;
  for (const move of pending) {
    if (move.unverified) continue;
    state.pan += move.dx;
    state.tilt += move.dy;
  }
  if (poseRequest?.pose === state) {
    pan = state.pan;
    tilt = state.tilt;
    if (pan !== before.pan || tilt !== before.tilt) {
      invalidatePoseFrames(poseRequest);
      shiftRangeToFit(state.limits, pan, tilt);
    }
  }
  return true;
}
// A stale writer can retain an overflow after another tab has calibrated.
// Only the Find that acknowledged this particular loss clears its marker.
function observeOverflow(state, stored) {
  if (stored?.receiptOverflow) state.receiptOverflow = stored.receiptOverflow;
  if (
    state.receiptOverflow &&
    (stored?.measuredOverflow === state.receiptOverflow ||
      state.measuredOverflow === state.receiptOverflow)
  )
    delete state.receiptOverflow;
}
// On a revision tie the bridge may still show the provisional lens. Keep
// the newest journal sequence and its conditional retry as a single unit.
function mergeCachedRecovery(state, stored, shared = state.sharedAim) {
  const source = stored?.sphereCalibration;
  if (
    state.reset ||
    !source ||
    (source.key === state.sphereCalibration?.key &&
      source.sequence < state.sphereCalibration.sequence)
  )
    return;
  const ownWrite = acceptedProvisionalWrite(stored, shared);
  const pending = stored.pendingLens;
  const retry =
    validLens(pending?.lens) &&
    Number.isSafeInteger(pending.revision) &&
    (!shared ||
      (pending.boot === shared.boot &&
        (pending.revision === shared.revision || ownWrite) &&
        !sameLens(pending.lens, shared)));
  if (!retry && !(ownWrite && !state.pendingLens && !state.provisionalWrite))
    return;
  if (ownWrite) state.provisionalWrite = stored.provisionalWrite;
  if (retry)
    state.pendingLens = {
      ...pending,
      revision: shared?.revision ?? pending.revision,
    };
  state.sphereCalibration = source;
  state.lens = retry ? pending.lens : stored.provisionalWrite.lens;
  if (poseRequest?.pose === state && !sameLens(lens, state.lens)) {
    lens = state.lens;
    showLimitsInfo();
  }
}
function writeCachedPose(state) {
  const stored = readCachedAim(state.key);
  // A peer published another run after this tab's read went out: the read
  // may describe the retired run and cannot replace that baseline (Q1551).
  if (state.aimFresh && retiredReply(state, state.aimReadBoot, state.sharedAim))
    state.aimFresh = false;
  retireCachedMoves(state, stored);
  mergeCachedRecovery(state, stored);
  const { pan, tilt, limits, lens, moves, reset } = state;
  const record = { pan, tilt, limits, lens, trusted: state.trusted };
  if (state.sphereCalibration)
    record.sphereCalibration = state.sphereCalibration;
  if (state.pendingLens) record.pendingLens = state.pendingLens;
  if (state.provisionalWrite) record.provisionalWrite = state.provisionalWrite;
  // Resolve the warnings first: they name the run of the bridge whose
  // settled coordinates the record starts from (Q1539).
  // aimWarnings reads the fresh flag; the write then consumes it (Q1540).
  const fresh = state.aimFresh;
  const warnings = aimWarnings(state, stored);
  state.aimFresh = false;
  // Another tab's accepted moves stay, with their displacement in the pose,
  // until a bridge read here shows their tickets settled. A tab whose own
  // move was refused cannot erase them (Q1517).
  const others = otherTabMoves(state, stored);
  const mine = settledBase(state);
  // A fresh legacy read supplies coordinates without comparable counters.
  // Keep its base explicitly empty so old warning counters cannot rebuild it.
  const legacy =
    fresh &&
    state.sharedAim &&
    state.sharedAim.revision === undefined &&
    state.sharedAim.issued === undefined;
  const { base: theirs, unsettled } = legacy ? {} : storedBase(stored, mine);
  const adoptStoredPose = (pose) => {
    record.pan = pose.pan;
    record.tilt = pose.tilt;
    record.limits = stored.limits ?? null;
    record.lens = stored.lens ?? null;
    record.sphereCalibration = stored.sphereCalibration;
    record.pendingLens = stored.pendingLens;
    record.provisionalWrite = stored.provisionalWrite;
  };
  if (theirs && !reset && newerBase(theirs, mine, warnings.warningBoot)) {
    // A peer read a later revision: start from its settled coordinates, not
    // this tab's older ones, and add each outstanding displacement once.
    adoptStoredPose(theirs);
    for (const move of [...moves, ...others]) {
      if (move.unverified || baseSettled(theirs, move)) continue;
      record.pan += move.dx;
      record.tilt += move.dy;
    }
    record.base = theirs;
  } else if (
    unsettled &&
    !reset &&
    newerBase(unsettled, mine, warnings.warningBoot)
  ) {
    // An older page's newer observation whose coordinates cannot be split
    // from its displacements: keep its pose, add this tab's own accepted
    // moves it does not list, and read the bridge again (Q1550).
    const listed = new Set(stored.moves?.map(receiptIdentity));
    adoptStoredPose(stored);
    for (const move of moves) {
      if (move.unverified || listed.has(receiptIdentity(move))) continue;
      record.pan += move.dx;
      record.tilt += move.dy;
    }
    observeAgain(state);
  } else {
    for (const move of others) {
      if (move.unverified) continue;
      if (Number.isFinite(record.pan)) record.pan += move.dx;
      if (Number.isFinite(record.tilt)) record.tilt += move.dy;
    }
    if (mine || stored?.base === null || (legacy && countedWarnings(warnings)))
      record.base = mine;
  }
  if (moves.length || others.length) record.moves = [...moves, ...others];
  // A stale tab may still hold receipts from a retired boot. Keep the
  // newer tab's pose and its receipts together when repairing the cache.
  if (
    state.sharedAim &&
    !fresh &&
    stored?.warningBoot &&
    stored.warningBoot !== state.sharedAim.boot
  ) {
    adoptStoredPose(stored);
    record.moves = stored.moves;
    if (theirs || stored.base === null) record.base = theirs ?? null;
    else delete record.base;
  }
  // Old installations or concurrent accepts can already exceed the window.
  // Keep the recoverable tail and require a measurement before publishing.
  observeOverflow(state, stored);
  record.measuredOverflow = state.measuredOverflow ?? stored?.measuredOverflow;
  delete state.measuredOverflow;
  if (moves.length > receiptLimit) state.moves = moves.slice(-receiptLimit);
  if (
    record.moves?.length > receiptLimit ||
    stored?.moves?.length > receiptLimit
  ) {
    state.receiptOverflow ??= crypto
      .getRandomValues(new Uint32Array(4))
      .join('-');
    if (record.moves) record.moves = record.moves.slice(-receiptLimit);
  }
  state.cachedMoveCount = record.moves?.length ?? 0;
  if (state.receiptOverflow) record.receiptOverflow = state.receiptOverflow;
  if (reset) record.reset = reset;
  if (state.rejected) record.rejected = state.rejected;
  if (state.travelUnconfirmed)
    record.travelUnconfirmed = state.travelUnconfirmed;
  const pending = pendingIds(state, stored);
  if (pending.length) record.pendingMoves = pending;
  // Another tab's unmeasured steps in this browser's shared copy stay there
  // until the bridge closes their tickets: a tab that never sent them cannot
  // clear them by writing its own pose (Q1460).
  const stripSteps = [...state.stripSteps, ...otherTabSteps(state, stored)];
  if (stripSteps.length) record.stripSteps = stripSteps;
  if (state.cachedWarnings) state.cachedWarnings = warnings;
  Object.assign(record, warnings);
  if (state.findInterrupted) record.findInterrupted = true;
  store.set(state.key, JSON.stringify(record));
}
// The bridge coordinates this tab last read, before its outstanding moves,
// with the run and counters that place them: { pan, tilt, boot, revision,
// issued, open }, or null while no read (or a local re-center) defines them.
function settledBase(state) {
  const shared = state.sharedAim;
  if (
    !shared ||
    state.reset ||
    !Number.isSafeInteger(shared.revision) ||
    !Number.isSafeInteger(shared.issued)
  )
    return null;
  const origin = movementOrigin(state);
  if (!Number.isFinite(origin.pan) || !Number.isFinite(origin.tilt))
    return null;
  const base = {
    pan: origin.pan,
    tilt: origin.tilt,
    revision: shared.revision,
    issued: shared.issued,
    open: Array.isArray(shared.openMoves)
      ? shared.openMoves.filter(Number.isSafeInteger)
      : [],
  };
  if (shared.boot !== undefined) base.boot = shared.boot;
  return base;
}
// The settled base a stored record carries. Pages from before Q1539 write
// their read's counters and coordinates but no base: when this tab has its
// own base to compare, recover one from the counters if every listed
// displacement is a ticket that observation still shows open, so the
// coordinates are the base plus exactly those moves. Otherwise return the
// counters alone as `unsettled` (Q1550).
function storedBase(stored, mine) {
  const base = validBase(stored?.base);
  if (
    base ||
    !mine ||
    stored?.base !== undefined ||
    !countedWarnings(stored) ||
    stored.reset ||
    stored.trusted !== true ||
    !Number.isFinite(stored.pan) ||
    !Number.isFinite(stored.tilt)
  )
    return { base };
  const counted = {
    pan: stored.pan,
    tilt: stored.tilt,
    revision: stored.warningRevision,
    issued: stored.warningIssued,
    open: Array.isArray(stored.warningOpenMoves)
      ? stored.warningOpenMoves
      : null,
  };
  if (stored.warningBoot !== undefined) counted.boot = stored.warningBoot;
  const moves = Array.isArray(stored.moves) ? stored.moves : [];
  if (
    !validBase(counted) ||
    !moves.every(
      (move) =>
        !move.unverified &&
        Number.isFinite(move.dx) &&
        Number.isFinite(move.dy) &&
        Number.isSafeInteger(move.ticket) &&
        move.boot === counted.boot &&
        !baseSettled(counted, move),
    )
  )
    return { base: null, unsettled: counted };
  for (const move of moves) {
    counted.pan -= move.dx;
    counted.tilt -= move.dy;
  }
  return { base: counted };
}
// Ask the bridge for a fresh observation once, on the live connection.
function observeAgain(state) {
  const request = bridgeRequest;
  if (request?.pose !== state || !request.ready || state.observing) return;
  state.observing = true;
  setTimeout(() =>
    refreshSharedAim(request, () => request === bridgeRequest).finally(
      () => delete state.observing,
    ),
  );
}
function validBase(base) {
  return base &&
    Number.isFinite(base.pan) &&
    Number.isFinite(base.tilt) &&
    Number.isSafeInteger(base.revision) &&
    Number.isSafeInteger(base.issued) &&
    Array.isArray(base.open) &&
    base.open.every(Number.isSafeInteger)
    ? base
    : null;
}
// Within one run the later revision (then the later ticket) wins. Across
// runs, the run the shared warnings now describe wins (Q1516, Q1539).
function newerBase(theirs, mine, boot) {
  if (!mine) return true;
  if ((theirs.boot ?? null) === (mine.boot ?? null))
    return (
      theirs.revision > mine.revision ||
      (theirs.revision === mine.revision && theirs.issued > mine.issued)
    );
  return boot !== undefined && theirs.boot === boot && mine.boot !== boot;
}
// A move whose ticket the base's own read showed closed is already in it.
const baseSettled = (base, move) =>
  Number.isSafeInteger(move.ticket) &&
  move.boot === base.boot &&
  move.ticket <= base.issued &&
  !base.open.includes(move.ticket);
// In-flight movement IDs are kept one by one. A writer adds its own and
// removes only IDs it has seen definitively answered, so a peer repairing
// the record cannot drop a nudge whose reply is still pending (Q1537).
function pendingIds(state, stored) {
  const ids = new Set(state.pendingMoves);
  if (Array.isArray(stored?.pendingMoves))
    for (const id of stored.pendingMoves)
      if (typeof id === 'string' && !state.closedMoves?.has(id)) ids.add(id);
  for (const id of journaledMoves(state.key))
    if (!state.closedMoves?.has(id)) ids.add(id);
  return [...ids];
}
// The shared record's pendingMoves list is a whole-record copy: a peer's write
// built from an earlier read can replace it after this tab added an ID, while
// this tab's reply is still out and it holds no receipt to repair it from.
// Each unresolved nudge therefore also keeps its own entry, keyed by bridge
// and attempt, written before the move is sent and removed only on a
// definitive answer. No other write touches it (Q1549). The record's list
// stays for pages from before this journal.
const journalPrefix = (key) => `gm-aim-pending:${key.slice(7)}#`;
const journaledMoves = (key) =>
  store
    .keys(journalPrefix(key))
    .map((entry) => entry.slice(journalPrefix(key).length))
    .filter((id) => /^[\w-]{1,64}$/.test(id));
// The bridge run this browser's shared record last described.
const cachedBoot = (state) => readCachedAim(state.key)?.warningBoot;
// A peer read a different run of the bridge while this reply was out: the
// reply may come from the retired run and must not set the baseline (Q1538).
function retiredReply(state, before, reply) {
  const now = cachedBoot(state);
  return now !== undefined && now !== before && reply?.boot !== now;
}
// Resolve the warning fields independently of the coordinates and movement tickets.
function aimWarnings(state, stored) {
  if (
    stored &&
    !countedWarnings(stored) &&
    !stored.sharedUnmeasured?.length &&
    !evictedMark(stored) &&
    countedWarnings(state.lastWarnings) &&
    (stored.warningBoot === undefined ||
      stored.warningBoot === state.lastWarnings.warningBoot)
  )
    stored = state.lastWarnings;
  const record = {};
  // Older bridges advanced only issued on a nudge. Compare both counters,
  // including empty observations, so a stale tab cannot undo either change.
  const shared = state.sharedAim;
  // Counters compare only within one run of the bridge. A bridge restarted
  // at this address, perhaps with a restored aim.json, can count from lower
  // numbers: the first tab to read it sets the new baseline, and tabs still
  // holding the old run's record cannot write over it (Q1516).
  const fresh =
    state.aimFresh && !retiredReply(state, state.aimReadBoot, shared);
  const sameRun = (shared?.boot ?? null) === (stored?.warningBoot ?? null);
  const current =
    countedAim(shared) &&
    ((!countedWarnings(stored) &&
      (stored?.warningBoot === undefined || sameRun)) ||
      (sameRun
        ? shared.revision > stored.warningRevision ||
          (shared.revision === stored.warningRevision &&
            shared.issued >= stored.warningIssued)
        : !!fresh));
  if (current) {
    record.warningRevision = shared.revision;
    record.warningIssued = shared.issued;
    if (Array.isArray(shared.openMoves))
      record.warningOpenMoves = shared.openMoves;
    if (shared.boot !== undefined) record.warningBoot = shared.boot;
    // An older cache has no counters. Its tickets beyond this observation
    // stay pending until a bridge read can speak for them.
    const later =
      sameRun && Array.isArray(stored?.sharedUnmeasured)
        ? stored.sharedUnmeasured.filter(
            (ticket) => Number.isSafeInteger(ticket) && ticket > shared.issued,
          )
        : [];
    record.sharedUnmeasured = [...shared.unmeasured, ...later].slice(-32);
  } else if (Array.isArray(stored?.sharedUnmeasured)) {
    record.warningRevision = stored.warningRevision;
    record.warningIssued = stored.warningIssued;
    if (Array.isArray(stored.warningOpenMoves))
      record.warningOpenMoves = stored.warningOpenMoves;
    if (stored.warningBoot !== undefined)
      record.warningBoot = stored.warningBoot;
    record.sharedUnmeasured = stored.sharedUnmeasured;
  } else {
    // Caches and bridges from before the warning counters.
    const legacy = shared ? shared.unmeasured : knownUnmeasured(state);
    if (legacy?.length) record.sharedUnmeasured = legacy;
  }
  // An evicted ticket's warning carries the revision that showed it. A
  // later calibration seen by any tab can clear it (Q1498, Q1518).
  const evicted = cachedEvictedMark(state, stored, current, sameRun);
  if (evicted) record.evictedUnmeasured = evicted;
  // Unlike a canceled Find, bridge uncertainty belongs to an observation.
  // A refused nudge cannot clear it. Dispatches can advance motion without
  // advancing revision, and only a later bridge observation proves recovery.
  const observations = [stored?.poseObservation, state.poseObservation];
  if (
    shared &&
    (countedAim(shared) ||
      Number.isSafeInteger(shared.motion) ||
      shared.poseUnknown === true)
  )
    observations.push({
      boot: shared.boot,
      motion: Number.isSafeInteger(shared.motion) ? shared.motion : -1,
      revision: Number.isSafeInteger(shared.revision) ? shared.revision : -1,
      unknown: shared.poseUnknown === true,
    });
  const eligible = observations.filter(
    (observation) =>
      observation &&
      observation.boot === record.warningBoot &&
      Number.isSafeInteger(observation.motion) &&
      Number.isSafeInteger(observation.revision),
  );
  eligible.sort(
    (a, b) =>
      b.motion - a.motion ||
      b.revision - a.revision ||
      Number(b.unknown) - Number(a.unknown),
  );
  state.poseObservation = eligible[0];
  if (state.poseObservation) record.poseObservation = state.poseObservation;
  if (countedWarnings(record)) state.lastWarnings = record;
  return record;
}
// A stored evicted-uncertainty mark: { revision } of the bridge record that
// showed it, or null.
function evictedMark(record) {
  const mark = record?.evictedUnmeasured;
  if (mark === true) return { revision: -1 };
  if (!mark || typeof mark !== 'object') return null;
  return { revision: Number.isSafeInteger(mark.revision) ? mark.revision : -1 };
}
function cachedEvictedMark(state, record, current, sameRun) {
  const shared = state.sharedAim;
  const stored = evictedMark(record);
  if (!shared) {
    // A peer can observe a calibration while this tab's aim read is down.
    // Without counters an absent mark cannot clear the restored warning.
    if (
      stored ||
      (Number.isSafeInteger(record?.warningRevision) &&
        Number.isSafeInteger(record.warningIssued) &&
        ((record.warningBoot ?? null) !==
          (state.cachedWarnings?.warningBoot ?? null) ||
          record.warningRevision >
            (state.cachedWarnings?.evictedUnmeasured?.revision ?? -1)))
    )
      return stored;
    return state.cachedWarnings?.evictedUnmeasured;
  }
  if (!current && Number.isSafeInteger(record?.warningRevision)) return stored;
  if (shared.evictedUnmeasured)
    return {
      revision: Number.isSafeInteger(shared.revision) ? shared.revision : -1,
    };
  // A fresh observation from a different run sets its own baseline (Q1516).
  if (current && !sameRun) return null;
  if (
    stored &&
    !(
      Number.isSafeInteger(shared.revision) && shared.revision > stored.revision
    )
  )
    return stored;
  return null;
}
// A ticket the bridge has issued and no longer lists as open is settled.
const ticketClosed = (state, ticket) =>
  ticket != null &&
  ticket <= state.sharedAim?.issued &&
  !state.sharedAim.openMoves?.includes(ticket);
// Accepted moves another tab stored with their tickets. This tab drops one
// only when its own bridge read shows the ticket settled (Q1517).
function otherTabMoves(state, stored) {
  const mine = new Set(state.moves.map(receiptIdentity));
  return (Array.isArray(stored?.moves) ? stored.moves : []).filter(
    (move) =>
      Number.isSafeInteger(move?.ticket) &&
      move.ticket > 0 &&
      Number.isFinite(move.dx) &&
      Number.isFinite(move.dy) &&
      (!state.sharedAim || canReplayMove(move, state.sharedAim)) &&
      !mine.has(receiptIdentity(move)) &&
      !ticketClosed(state, move.ticket),
  );
}
function otherTabSteps(state, stored) {
  return (stored?.stripSteps ?? []).filter(
    (step) =>
      !state.knownSteps?.has(step.attempt) &&
      !state.stripSteps.some((mine) => mine.attempt === step.attempt) &&
      !ticketClosed(state, step.ticket),
  );
}
function invalidatePoseFrames(request) {
  // Even a move away and back invalidates pending and held captures (Q993).
  request.poseGeneration = (request.poseGeneration ?? 0) + 1;
  delete request.refusedPoseGenerations;
  delete request.poseFrame;
}
function acceptMovement(request, receipt) {
  const { dx, dy, ticket, attempt, aim: shared } = receipt;
  const move = { dx, dy, ticket, attempt, boot: receipt.boot ?? shared?.boot };
  invalidatePoseFrames(request);
  const state = request.pose;
  // A reply and the last aim read can straddle a restart in either order.
  // Keep the receipt until a conditional write obtains the live aim record.
  const observed =
    state.sharedAim ??
    (state.cachedWarnings?.warningBoot && {
      boot: state.cachedWarnings.warningBoot,
    });
  if (ticket && observed && !matchesAim(move, observed)) {
    if (!state.moves.some((held) => held.attempt === attempt))
      state.moves.push({ ...move, unverified: true });
    return cachePose(state);
  }
  // This address may have reconnected while the receipt was in flight.
  // Its latest read already includes every issued ticket that is closed.
  if (
    ticket <= state.sharedAim?.issued &&
    !state.sharedAim.openMoves?.includes(ticket)
  )
    return;
  // An open ticket can already be counted locally while its aim save is pending.
  if (ticket != null && state.moves.some((held) => held.attempt === attempt))
    return;
  // Adopt the committed travel directly on its live connection. If a save is
  // in flight, let its existing revision check order the receipt and the save.
  if (shared && request === bridgeRequest && request.ready && !state.writing) {
    reconcileAim(request, shared);
    return cachePose(state);
  }
  state.moves.push(move);
  if (state === poseRequest.pose) {
    pan += dx;
    tilt += dy;
    shiftRangeToFit(limits, pan, tilt);
    Object.assign(state, { pan, tilt, limits });
    if (request !== bridgeRequest) showPose(true);
  } else {
    state.pan += dx;
    state.tilt += dy;
    shiftRangeToFit(state.limits, state.pan, state.tilt);
  }
  return cachePose(state);
}
// Coordinates before this browser's outstanding movements. Older shared
// records may need one or both axes from the local estimate.
function movementOrigin(state) {
  const origin = { pan: state.pan, tilt: state.tilt };
  for (const move of state.moves) {
    if (move.unverified) continue;
    origin.pan -= move.dx;
    origin.tilt -= move.dy;
  }
  return origin;
}
function resetConfirmed(state, reset, shared) {
  if (!reset?.id || !shared?.resets?.includes(reset.id)) return false;
  if (reset.receiptOverflow && Number.isSafeInteger(reset.measuredThrough))
    state.measuredOverflow = reset.receiptOverflow;
  return true;
}
function acceptedProvisionalWrite(state, shared) {
  const write = state?.provisionalWrite;
  return (
    !!write?.writer &&
    write.writer === shared?.writer &&
    write.boot === shared.boot &&
    validLens(write.lens)
  );
}
// readBoot is the run this browser's shared record described when the read
// was sent. The observation stays fresh only while no peer has published a
// different run since then: publishing can wait (for the panorama restore,
// say), and the check at receipt cannot speak for that wait (Q1551). A reply
// from a run already retired at receipt passes fresh = false: it still
// settles the pose and its observation, but cannot set a new baseline
// (Q1553).
function reconcileAim(
  request,
  shared,
  readBoot = cachedBoot(request.pose),
  fresh = true,
) {
  const state = request.pose;
  state.aimGeneration++;
  const before = { pan: state.pan, tilt: state.tilt, lens: state.lens };
  mergeCachedRecovery(state, readCachedAim(state.key), shared);
  const ownProvisional =
    !state.reset && acceptedProvisionalWrite(state, shared);
  const pending = state.pendingLens;
  if (ownProvisional && pending) pending.revision = shared.revision;
  if (!ownProvisional) delete state.provisionalWrite;
  const keepPendingLens =
    !state.reset &&
    validLens(pending?.lens) &&
    Number.isSafeInteger(pending.revision) &&
    pending.revision === shared.revision &&
    pending.boot === shared.boot &&
    !sameLens(pending.lens, shared);
  // The unchanged bridge revision may hold our own older provisional lens.
  // Keep recovery intent and its source together until a newer revision/boot
  // supersedes them or a matching lens acknowledges a lost POST response.
  if (pending && !keepPendingLens) delete state.pendingLens;
  state.sharedAim = request.sharedAim = shared;
  state.aimFresh = fresh;
  state.aimReadBoot = readBoot;
  delete state.cachedWarnings;
  aimWarnings(state, readCachedAim(state.key));
  const origin = movementOrigin(state);
  if (
    state.rejected &&
    Number.isFinite(shared.pan) &&
    Number.isFinite(shared.tilt)
  ) {
    if (!state.reset) limits = lens = null;
    delete state.rejected;
  }
  // A response can arrive after this read took its snapshot. Tickets issued
  // later are still due even though the snapshot cannot list them yet.
  const open = new Set(shared.openMoves);
  state.moves = state.moves.filter(
    (move) =>
      canReplayMove(move, shared) &&
      (!move.ticket || move.ticket > shared.issued || open.has(move.ticket)),
  );
  // Journal-confirmed receipts can now identify this boot even if the next
  // read fails and only the cached warning list is available.
  for (const move of state.moves) {
    move.boot = shared.boot;
    delete move.unverified;
  }
  // Another tab's Find limits can settle a step this page could not measure.
  state.stripSteps = state.stripSteps.filter(
    (step) => !ticketClosed(state, step.ticket),
  );
  // Re-center without a range and Find limits explicitly set a new origin.
  // A newer shared revision can already include that reset and subsequent moves.
  if (state.reset?.id && Array.isArray(shared.resets)) {
    // Q1228: only a write carrying this reset's ID commits it, even if its
    // reply was lost. Any other newer revision is an independent write (from
    // another browser, or this page's own earlier save): rebase onto it.
    if (resetConfirmed(state, state.reset, shared)) delete state.reset;
    else if (
      state.reset.untracked !== undefined &&
      Number.isSafeInteger(shared.untracked) &&
      shared.untracked !== state.reset.untracked
    ) {
      // A measured center is true only until the camera moves. Another
      // client moved it without a ticket (a goto or an untracked step) after
      // Find limits' last step, so the measurement cannot be rebased: the
      // position needs a fresh Find (Q1531).
      delete state.reset;
      state.findInterrupted = true;
      limits = lens = null;
    } else state.reset.revision = shared.revision;
  } else if (state.reset) {
    // Older bridges and caches have no reset IDs.
    // A timed-out write from this page may have won the preceding revision.
    // It cannot supersede a local re-center made while its response was pending.
    if (
      shared.writer &&
      shared.writer === state.reset.writer &&
      shared.revision === state.reset.revision + 1
    )
      state.reset.revision = shared.revision;
    state.reset.revision ??= shared.revision;
    if (state.reset.revision !== shared.revision) delete state.reset;
  }
  if (!state.reset) {
    pan = shared.pan ?? origin.pan;
    tilt = shared.tilt ?? origin.tilt;
    for (const move of state.moves) {
      pan += move.dx;
      tilt += move.dy;
    }
  }
  // A complete counted pose can also report that it has no calibration.
  if (
    !state.reset &&
    countedAim(shared) &&
    Number.isFinite(shared.pan) &&
    Number.isFinite(shared.tilt)
  ) {
    if (shared.panMax === undefined) limits = null;
    if (!(shared.fovH > 0) && !keepPendingLens) {
      lens = null;
      delete state.sphereCalibration;
    }
  }
  if (!state.reset && shared.panMax !== undefined)
    limits = {
      panMin: shared.panMin,
      panMax: shared.panMax,
      tiltMin: shared.tiltMin,
      tiltMax: shared.tiltMax,
    };
  if (!state.reset && shared.fovH > 0 && !keepPendingLens && !ownProvisional) {
    lens = {
      fovH: shared.fovH,
      fovV: shared.fovV,
      tiltDegPerUnit: shared.tiltDegPerUnit,
    };
    delete state.sphereCalibration;
    delete state.pendingLens;
  }
  if (keepPendingLens) lens = { ...pending.lens };
  else if (ownProvisional) lens = { ...state.provisionalWrite.lens };
  shiftRangeToFit(limits, pan, tilt);
  Object.assign(state, {
    pan,
    tilt,
    limits,
    lens,
    trusted: Number.isFinite(pan) && Number.isFinite(tilt),
  });
  // Any change of the effective pose makes held and pending pictures stale,
  // even when a later reconciliation brings the estimate back to the same
  // coordinates (+100, +50, +100) (Q1480).
  if (state.pan !== before.pan || state.tilt !== before.tilt) {
    invalidatePoseFrames(request);
    if (bridgeRequest?.pose === state && bridgeRequest !== request)
      invalidatePoseFrames(bridgeRequest);
  }
  if (request === bridgeRequest && !sameLens(before.lens, lens))
    showLimitsInfo();
}
const legacyAimFields = [
  'updated',
  'pan',
  'tilt',
  'panMin',
  'panMax',
  'tiltMin',
  'tiltMax',
  'fovH',
  'fovV',
  'tiltDegPerUnit',
];
// Read the bridge's shared aim again before and during a position-dependent
// run. A connected peer learns otherwise only when its own write conflicts,
// so another tab's stopped Strip scan step, travel or measured move would
// stay invisible to it (Q1479). Reconciles only a changed record, and never
// while this page's own write is out. Returns false when the read failed.
async function refreshSharedAim(request, current) {
  for (let tries = 0; tries < 3; tries++) {
    if (request.pose.writing) await request.pose.writing;
    if (!current()) return false;
    const known = request.sharedAim;
    const staleShotAim = request.shotAimStale;
    // A write can start and finish before this response arrives (Q1503).
    const observed = request.pose.aimGeneration;
    const before = cachedBoot(request.pose);
    let shared;
    try {
      shared = await bridgeJson('/api/aim', undefined, 5000);
    } catch {
      return false;
    }
    if (!current()) return false;
    if (!shared || typeof shared !== 'object' || Array.isArray(shared))
      return false;
    // A write that began during the read settles first; then read again.
    // So does a peer's read of a newer bridge run (Q1538).
    if (
      request.pose.writing ||
      known !== request.sharedAim ||
      observed !== request.pose.aimGeneration ||
      retiredReply(request.pose, before, shared)
    )
      continue;
    const legacy = shared.revision === undefined && shared.issued === undefined;
    if (
      [shared.revision, shared.issued].some(
        (n) => n !== undefined && (!Number.isSafeInteger(n) || n < 0),
      ) ||
      legacyAimFields.some(
        (key) => shared[key] != null && !Number.isFinite(shared[key]),
      ) ||
      (legacy && !legacyAimFields.some((key) => Number.isFinite(shared[key])))
    )
      return false;
    const changed =
      request.aimUnknown ||
      !known ||
      shared.boot !== known.boot ||
      shared.revision !== known.revision ||
      shared.issued !== known.issued ||
      shared.motion !== known.motion ||
      shared.poseUnknown !== known.poseUnknown ||
      (legacy && legacyAimFields.some((key) => shared[key] !== known[key]));
    if (changed) {
      reconcileAim(request, shared, before);
      const recover = request.aimUnknown;
      request.aimUnknown = false;
      if (
        recover &&
        (request.pose.moves.length ||
          request.pose.reset ||
          request.pose.pendingLens)
      )
        saveAim(false, request);
      else cachePose(request.pose);
    }
    // Another connection's trip is still moving the camera. This page's own
    // settled trip can still be listed while its done notice is in flight.
    const adoptTrip =
      shared.trip &&
      !request.trip &&
      shared.trip.travelId !== request.settledTravelId;
    if (adoptTrip) resumeTrip(request, shared.trip);
    if (changed || adoptTrip) showPose(true, false);
    if (adoptTrip) updateAimControls();
    confirmShotAim(request, staleShotAim);
    return true;
  }
  return false;
}
function saveAim(now, request = poseRequest) {
  if (request !== poseRequest) return;
  if (!request?.pose || (!request.ready && !request.pose.reset)) return;
  const state = request.pose;
  Object.assign(state, { pan, tilt, limits, lens });
  cachePose(state);
  clearTimeout(request.aimSaveTimer);
  if (request !== bridgeRequest || !request.ready || request.aimUnknown) return;
  if (now) return flushAim(request);
  request.aimSaveTimer = setTimeout(() => flushAim(request), 800);
}
async function flushAim(request) {
  let writing;
  await withAimCacheLock(request.pose, () => {
    if (request !== bridgeRequest || !connected || request.aimUnknown) return;
    mergeCachedRecovery(request.pose, readCachedAim(request.pose.key));
    writing = publishAim(request);
  });
  return writing;
}
async function publishAim(request) {
  const state = request.pose;
  if (
    state.receiptOverflow &&
    (state.reset?.measuredThrough === undefined ||
      state.reset.receiptOverflow !== state.receiptOverflow)
  )
    return;
  if (state.writing) {
    state.queued = request;
    return state.writing;
  }
  clearTimeout(request.aimSaveTimer);
  // Build the POST only when it gets its turn, using the latest pose, receipts
  // and revision. The bridge owns the lock even across same-address reconnects.
  const moves = state.moves.slice(0, 128);
  const reset = state.reset;
  const body = {
    pan: state.pan,
    tilt: state.tilt,
    ...state.limits,
    ...state.lens,
  };
  for (const move of state.moves.slice(moves.length)) {
    if (move.unverified) continue;
    body.pan -= move.dx;
    body.tilt -= move.dy;
  }
  if (state.limits) shiftRangeToFit(body, body.pan, body.tilt);
  const estimate = JSON.stringify(body);
  if (state.rejected === estimate) return;
  const tickets = moves.map((move) => move.ticket).filter(Boolean);
  // A failed read (or a ticket from a newly upgraded bridge) requires a
  // revision conflict before publishing. Older bridges return no revision.
  const revision = moves.some(
    (move) =>
      move.unverified || (move.ticket && !matchesAim(move, request.sharedAim)),
  )
    ? -1
    : request.sharedAim?.revision;
  if (!request.sharedAim || revision !== undefined || tickets.length)
    body.settle = {
      revision: revision ?? -1,
      boot: request.sharedAim?.boot,
      tickets,
      writer: aimWriter,
    };
  if (body.settle && reset?.id) {
    body.settle.reset = reset.id;
    if (reset.measuredThrough !== undefined)
      body.settle.measuredThrough = reset.measuredThrough;
    if (reset.untracked !== undefined) body.settle.untracked = reset.untracked;
  }

  // Give this provisional lens its own writer ID before dispatch. A retry
  // keeps that ID across a lost response. A peer's publication replaces it,
  // even if the peer chose exactly the same lens.
  if (body.settle?.boot && !reset && provisionalSphereLens(request)) {
    if (
      state.provisionalWrite?.boot !== body.settle.boot ||
      !sameLens(state.provisionalWrite?.lens, body)
    ) {
      state.provisionalWrite = {
        boot: body.settle.boot,
        writer: crypto.getRandomValues(new Uint32Array(4)).join('-'),
        lens: { ...state.lens },
      };
    }
    body.settle.writer = state.provisionalWrite.writer;
    writeCachedPose(state);
  }
  // A Find finishing during an older write waits for its queued calibration
  // to reach the bridge before offering the automatic sweep.
  let finish;
  state.aimGeneration++;
  state.writing = new Promise((resolve) => (finish = resolve));
  let saved = false;
  const before = cachedBoot(state);
  try {
    const { r, shared } = await postAim(body);
    // A reply from a run a peer has since replaced cannot set the baseline.
    const retired = !!shared && retiredReply(state, before, shared);
    if (r.status === 400) {
      state.rejected = estimate;
      // Keep the displayed estimate until a reread. Close the rejected moves'
      // tickets with the next valid write without replaying their displacement.
      for (const move of moves) move.dx = move.dy = 0;
      if (state.reset === reset) delete state.reset;
      cachePose(state);
      if (bridgeRequest?.pose !== state) return;
      if (request !== bridgeRequest && bridgeRequest.sharedAim) {
        // This address has already been read again while the POST was pending.
        reconcileAim(bridgeRequest, bridgeRequest.sharedAim);
        showPose(true);
      } else if (bridgeRequest.ready) {
        showPoseLabel();
        setStatus(
          'The bridge rejected this aim estimate. Reconnect to read the shared pose.',
          true,
        );
      }
      return;
    }
    if (request !== poseRequest) return;
    if (r.status === 409 && shared) {
      reconcileAim(request, shared, before, !retired);
      showPose(true);
    } else if (r.ok) {
      if (shared) {
        state.sharedAim = request.sharedAim = shared;
        state.aimFresh = !retired;
        state.aimReadBoot = before;
        if (state.reset && state.reset !== reset)
          state.reset.revision = shared.revision;
      }
      const settled = new Set(moves);
      state.moves = state.moves.filter((move) => !settled.has(move));
      resetConfirmed(state, reset, shared);
      if (state.reset === reset) delete state.reset;
      delete state.rejected;
      if (state.pendingLens && sameLens(state.pendingLens.lens, body))
        delete state.pendingLens;
      else if (state.pendingLens && shared)
        Object.assign(state.pendingLens, {
          revision: shared.revision,
          boot: shared.boot,
        });
      if (!acceptedProvisionalWrite(state, shared))
        delete state.provisionalWrite;
      saved = true;
      await cachePose(state);
      showPoseLabel();
      if (state.moves.length) state.queued = request;
    }
  } catch {
    // Keep receipts on network failure or timeout. A later conditional write
    // reconciles a lost response even if the first POST reaches the bridge late.
  } finally {
    state.writing = false;
    const next = state.queued;
    delete state.queued;
    finish(next ? flushAim(next) : saved);
  }
  return saved;
}
// Bound both headers and JSON. Only the winner of this race reaches the pose
// state, even if an already transmitted request completes after its deadline.
async function postAim(body) {
  const controller = new AbortController();
  let timer;
  const send = async () => {
    const r = await api('/api/aim', {
      method: 'POST',
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const shared =
      body.settle && (r.ok || r.status === 409) ? await r.json() : null;
    return { r, shared };
  };
  try {
    return await Promise.race([
      send(),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('aim write timed out')),
          6000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
// The selected bridge's sphere key and calibration are settled before it can paint (Q737): if its aim
// read fails, the sphere still switches to its own key and only this browser's copy for that bridge is
// used, so its frames can never be painted with, or saved under, the previous bridge's state.
async function loadAim(request, current) {
  // At most three GETs in all, each bounded, including a body that stalls
  // after headers. The connection token owns cancellation on reconnect,
  // switch or jack out. Resolves with the record and the run this browser's
  // shared record described when it was sent, or null.
  let tries = 0;
  const read = async () => {
    const controller = (request.aimController = new AbortController());
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      while (tries < 3) {
        tries++;
        const before = cachedBoot(request.pose);
        const r = await api('/api/aim', { signal: controller.signal });
        if (!r.ok) throw new Error(`aim read failed: HTTP ${r.status}`);
        const record = await r.json();
        if (!record || typeof record !== 'object' || Array.isArray(record))
          throw new Error('invalid aim record');
        // A peer read a newer run meanwhile: read the live bridge again.
        if (!retiredReply(request.pose, before, record))
          return { record, before };
      }
      throw new Error('aim read raced a bridge restart');
    } catch {
      // Unknown, not empty: never post a guess over the bridge's own copy.
      request.aimUnknown = true;
      return null;
    } finally {
      clearTimeout(timeout);
      request.aimController = null;
    }
  };
  let theirs = await read();
  if (!current()) return;
  if (theirs) {
    reconcileAim(request, theirs.record, theirs.before);
    if (theirs.record.trip) resumeTrip(request, theirs.record.trip);
  } else {
    const state = request.pose;
    state.cachedWarnings = aimWarnings(state, readCachedAim(state.key));
  }
  try {
    const sp = sphereNow();
    // Paint the previous bridge's keeper has not saved yet (its autosave timer
    // is still running) goes to storage before the clear below drops it (Q757).
    sphereKeep.checkpoint();
    sp.clear();
    const key = `gm-sphere:${base}`;
    sp.calib = null;
    const state = request.pose;
    const adoptSphereLens = (storedLens, sequence) => {
      if (
        !current() ||
        !validLens(storedLens) ||
        !limits ||
        (lens && state.sphereCalibration?.key !== key) ||
        (state.sphereCalibration?.key === key &&
          sequence < state.sphereCalibration.sequence)
      )
        return;
      if (sameLens(lens, storedLens)) return;
      lens = {
        fovH: storedLens.fovH,
        fovV: storedLens.fovV,
        tiltDegPerUnit: storedLens.tiltDegPerUnit,
      };
      state.sphereCalibration = { key, sequence };
      Object.assign(state, { lens });
      // Legacy bridges cannot condition this full-pose write on the read
      // revision. Keep their recovery local until a user changes the aim.
      if (
        (request.ready || acceptedProvisionalWrite(state, request.sharedAim)) &&
        Number.isSafeInteger(request.sharedAim?.revision)
      ) {
        state.pendingLens = {
          lens: { ...lens },
          revision: request.sharedAim.revision,
          boot: request.sharedAim.boot,
        };
        if (request.ready) saveAim(false, request);
        else cachePose(state);
      } else cachePose(state);
      showPose(true, false);
      showLimitsInfo();
    };
    request.sphereReplaying = true;
    const storedLens = await sphereKeep.use(
      key,
      current,
      adoptSphereLens,
      () => {
        request.sphereReplaying = false;
      },
    );
    if (!current()) return;
    request.sphereKey = key;
    adoptSphereLens(storedLens, sphereKeep.calibrationSequence);
  } catch {
    /* keep the estimate as it is */
  }
  // The panorama restore can wait on IndexedDB for any length of time, and
  // the read is published only afterwards. If a peer published another run
  // of the bridge meanwhile, this read may describe the retired run: read
  // again within the same budget, or keep the peer's observation (Q1551).
  const state = request.pose;
  while (theirs && retiredReply(state, theirs.before, theirs.record)) {
    theirs = await read();
    if (!current()) return;
    if (theirs) {
      reconcileAim(request, theirs.record, theirs.before);
      continue;
    }
    state.aimFresh = false;
    const stored = readCachedAim(state.key);
    state.cachedWarnings = aimWarnings(state, stored);
    if (
      stored?.trusted === true &&
      Number.isFinite(stored.pan) &&
      Number.isFinite(stored.tilt)
    ) {
      pan = state.pan = stored.pan;
      tilt = state.tilt = stored.tilt;
    }
  }
}
function showPoseLabel() {
  if (atSlot && poseLost(poseRequest)) {
    atSlot = 0;
    renderKeys();
  }
  // Offline, a timed-out trip's pose is unknown until a reconnect checks it.
  if (poseRequest?.shotAimStale) {
    $('pose').textContent =
      poseRequest === bridgeRequest
        ? 'Position unknown. Checking with the bridge…'
        : 'Position unknown. Jack in to check with the bridge.';
    return;
  }
  if (
    moveReplyPending(poseRequest) ||
    awaitingMoveOrigin(poseRequest) ||
    (!bridgeRequest &&
      (poseRequest?.pose?.travelUnconfirmed ||
        poseRequest?.pose?.pendingMoves.size))
  ) {
    $('pose').textContent = 'Position unknown';
    return;
  }
  const backlog = receiptProblem(poseRequest?.pose);
  if (backlog) {
    $('pose').textContent = backlog;
    return;
  }
  if (positionUnknown(poseRequest?.pose)) {
    $('pose').textContent = 'Position unknown. Run Find limits to measure it.';
    return;
  }
  if (stripUnmeasured(poseRequest?.pose)) {
    $('pose').textContent =
      `Pan ${sgn(pan)} · Tilt ${sgn(tilt)} (last estimate). Strip scan step unmeasured. Run Find limits to recover the position.`;
    return;
  }
  const target = bridgeRequest?.trip ?? aim;
  const rejected = poseRequest?.pose?.rejected
    ? ', not saved because the bridge rejected it'
    : '';
  $('pose').textContent =
    `Pan ${sgn(pan)} · Tilt ${sgn(tilt)} (estimated${target ? ', moving' : ''}${rejected})`;
}
function showPose(instant, persist = true) {
  if (!renderPose(instant)) return;
  store.set('gm-pan', pan);
  store.set('gm-tilt', tilt);
  if (base && persist) saveAim();
}
// Draw the pose without storing it anywhere: a dropped drag preview changed
// nothing about the camera, so it must not overwrite a newer saved aim from
// another tab or post one to the bridge (Q1378).
function renderPose(instant) {
  if (bridgeRequest && !bridgeRequest.ready) {
    $('pose').textContent = bridgeRequest.snapshotReady
      ? 'Aim unavailable. Open Uplink and select Jack in to retry.'
      : 'Loading camera aim…';
    $('range').hidden = true;
    return false;
  }
  const target = bridgeRequest?.trip ?? aim;
  showPoseLabel();
  const mp = target ? target.p : pan,
    mt = target ? target.t : tilt,
    k = degPer(),
    kt = degPerTilt();
  scene?.setPose(
    Math.max(-175, Math.min(175, mp * k)),
    Math.max(-60, Math.min(60, mt * kt)),
    instant,
  );
  showRange();
  updateArrows();
  return true;
}
// Re-center: with a known range, move to the middle of it; otherwise just zero the estimate.
$('recenter').onclick = () => {
  if (
    bridgeRequest &&
    (!bridgeRequest.ready || moveReplyPending(bridgeRequest))
  )
    return;
  if (limits && connected) return aimTo(0, 0, true);
  pan = tilt = 0;
  if (poseRequest) delete poseRequest.pose.findInterrupted;
  if (poseRequest)
    poseRequest.pose.reset = {
      id: crypto.getRandomValues(new Uint32Array(4)).join('-'),
      revision: poseRequest.sharedAim?.revision,
      measuredThrough: poseRequest.sharedAim?.issued ?? 0,
      writer: aimWriter,
    };
  showPose();
};
showPose(true, false);

// Aim speed: the step size of one nudge (and of each repeat while a control is held). Remembered.
const STEPS = { fine: 4, normal: 10, fast: 15 }; // the bridge accepts up to 20; one step a second
let aimSens = store.get('gm-aim', 'normal');
if (!STEPS[aimSens]) aimSens = 'normal';
const stepSize = () => STEPS[aimSens];
for (const r of document.querySelectorAll('input[name="aim"]')) {
  r.checked = r.value === aimSens;
  r.onchange = () => {
    aimSens = r.value;
    store.set('gm-aim', aimSens);
    setStatus(`Aim speed: ${aimSens} (${stepSize()} a step).`);
  };
}
let finding = false; // Find limits is running: no other moves
const STEP_MS = 1150; // the bridge allows one move a second
const TRAVEL_MS = 700; // a guess at how long one queued step takes to run

// Use the monotonic clock so a wall-clock correction cannot extend a nudge.
function nudgeRemaining(request) {
  return Math.min(TRAVEL_MS, (request.settlesAt ?? 0) - performance.now());
}

// Startup, zoom and the settled refresh after a move share one timer.
// An automatic refresh remembers how many survey lines existed when it was
// armed, so its completion knows whether a survey spoke since (Q1458).
let autoSnapArmed = null;
// The controller signal of whichever capture that timer will take (Q1489).
let autoSnapSignal = null;
// What an owed refresh carries across a scan: the survey line count, the
// stage permission with the display generation that granted it (Q1464), and
// whether it is a recall's arrival read with its deadline (Q1465).
const armedPolicy = (armed) => ({
  surveyWrites: armed.surveyWrites,
  showOnStage: armed.showOnStage,
  generation: armed.generation,
  afterArrival: armed.request.arrivalRefreshSignal === armed.signal,
});
function oweRefresh(
  request,
  { surveyWrites, showOnStage, generation, afterArrival },
) {
  // The earliest arming's survey count wins: a survey since then still
  // counts. The latest arming's stage and arrival policy wins.
  request.owedRefresh = {
    surveyWrites: request.owedRefresh?.surveyWrites ?? surveyWrites,
    showOnStage,
    generation,
    afterArrival,
  };
}
function scheduleSnapshot(
  ms,
  auto = true,
  showOnStage = true,
  surveyWrites = surveyStatusWrites,
  generation = displayGeneration,
) {
  const request = bridgeRequest;
  const { signal } = request.snapshotController;
  clearTimeout(autoSnapTimer);
  autoSnapSignal = signal;
  const armed = (autoSnapArmed = auto
    ? { request, signal, surveyWrites, showOnStage, generation }
    : null);
  autoSnapTimer = setTimeout(() => {
    autoSnapTimer = 0;
    if (autoSnapArmed === armed) autoSnapArmed = null;
    // A scan holding the camera when this fires leaves the refresh owed; its
    // release re-arms it (Q1454).
    if (!signal.aborted && connected && auto && request.scanActive)
      oweRefresh(request, armedPolicy(armed));
    if (signal.aborted || !connected || liveOn || request.scanActive) return;
    if (request.trip) return; // its release will re-arm the first frame
    const ownsStage = showOnStage && generation === displayGeneration;
    if (ownsStage || auto || request.initialSnapshotPending)
      snapshot(auto, ownsStage, {
        // A transit capture can re-arm this timer. Keep the arrival policy
        // with the recall that owns the upcoming settled frame.
        afterArrival: request.arrivalRefreshSignal === signal,
        armedSurveyWrites: auto ? surveyWrites : undefined,
      });
  }, ms);
}
async function move(dx, dy, quiet, afterArrival = false) {
  if (!aimReady()) return false;
  const request = bridgeRequest;
  const backlog = receiptProblem(request.pose);
  if (backlog) {
    if (!quiet) setStatus(backlog, true);
    return false;
  }
  stopSurvey(); // moving stops the survey, even a capture still on its way
  closeGrid();
  if (finding || stripping || Date.now() - lastMove < 1100) return false;
  [dx, dy] = room(dx, dy);
  if (!dx && !dy) {
    if (!quiet) setStatus("That's the wall. The neck stops there (estimated).");
    return false;
  }
  if (sweeping === aimRun) {
    cancelAim();
    cancelSweep();
  }
  lastMove = Date.now();
  // The before-frame belongs to this Live attempt; a retry must not finish
  // its comparison with a frame from another stream (Q1279).
  const before = liveFrame();
  const beforeLive = liveToken;
  if (!quiet) setStatus('Nudging...');
  const poseGeneration = request.poseGeneration;
  const refusedPoseGenerations = request.refusedPoseGenerations;
  const poseFrame = request.poseFrame;
  const initialSnapshotPending = request.initialSnapshotPending;
  const { signal } = request.snapshotController;
  // The stage this nudge may refresh is the one shown when it started. A Tape
  // View while the reply is pending supersedes it: the settled refresh still
  // updates the caches but leaves that picture on stage (Q1491). A zoom asked
  // for meanwhile is a camera request, which the settled refresh carries.
  const stageGeneration = displayGeneration;
  // The camera can move before its acknowledgment reaches us.
  invalidatePoseFrames(request);
  const pendingGeneration = request.poseGeneration;
  // All shots waits for this nudge's reply and settling time before it plans
  // a route or takes its first picture (Q1422). The pose is shared by every
  // Jack-in to this address, so the record lives there.
  let nudgeDone;
  const nudge = new Promise((resolve) => (nudgeDone = resolve));
  (request.pose.nudges ??= new Set()).add(nudge);
  try {
    const accepted = await trackedMove(request, dx, dy);
    const cached = acceptMovement(request, accepted);
    // The camera is still traveling for this step's budget (Q1232), timed on
    // the monotonic clock (Q1234), even if another Jack-in owns the page now.
    request.settlesAt = request.pose.settlesAt = performance.now() + TRAVEL_MS;
    // Publish the acknowledgment after its displacement is durable.
    await cached;
    if (request !== bridgeRequest) return false;
    foley.servo(TRAVEL_MS / 1000);
    if (dx) request.blocked[dx > 0 ? 'l' : 'r'] = false;
    if (dy) request.blocked[dy > 0 ? 'd' : 'u'] = false;
    if (atSlot) {
      atSlot = 0; // moved off the saved shot
      renderKeys();
    }
    showPose();
    wallCheck(request, dx, dy, before, beforeLive);
    request.arrivalRefreshSignal = afterArrival ? signal : null;
    const tapeSince =
      tapeViewGeneration > stageGeneration &&
      tapeViewGeneration === displayGeneration;
    if (!liveOn)
      scheduleSnapshot(
        TRAVEL_MS + 300,
        true,
        true,
        surveyStatusWrites,
        tapeSince ? stageGeneration : displayGeneration,
      );
    if (!quiet) setStatus('Nudged one small step.');
    return true;
  } catch (e) {
    if (e instanceof UnconfirmedMove) {
      showUnconfirmedMove(request, e.message);
      return false;
    }
    if (request !== bridgeRequest) return false;
    // The bridge's 429 refuses dispatch before camera.move(). Only undo this
    // attempt's fence: later movement, zoom or scans must keep it invalidated.
    if (
      e.status === 429 &&
      request.poseGeneration === pendingGeneration &&
      request.snapshotController.signal === signal &&
      !signal.aborted
    ) {
      // Captures asked for both before and during this refused attempt still
      // show the same view. The next movement invalidates this allowance.
      request.refusedPoseGenerations = new Set([
        ...(refusedPoseGenerations ?? []),
        poseGeneration,
      ]);
      if (initialSnapshotPending && !request.poseFrame)
        request.initialSnapshotPending = true;
      if (
        poseFrame?.pose === settledPose() &&
        (!request.poseFrame || poseFrame.cap > request.poseFrame.cap)
      )
        request.poseFrame = poseFrame;
      scheduleInitialSnapshot();
    }
    setStatus(`Lost the angle. Move failed: ${e.message}`, true);
    return false;
  } finally {
    request.pose.nudges.delete(nudge);
    nudgeDone();
  }
}
// Reading the picture cheaply: a 32 x 18 gray copy of the live video, when it is playing and readable.
const liveFrame = () =>
  liveOn && $('video').readyState >= 2 ? lim.gray($('video')) : null;
let liveNoise = 1;
// Edge detection in normal use: a real step that leaves the live picture unchanged hit the wall.
// Edge detection in normal use. A wall counts only when two moves in a row in
// the same direction leave the live picture unchanged (one can just be the
// video lagging), and never on a plain view (a blank wall looks the same
// moving or not).
const dirOf = (dx, dy) =>
  dx > 0 ? 'r' : dx < 0 ? 'l' : dy > 0 ? 'u' : dy < 0 ? 'd' : '';
function plain(frame) {
  let sum = 0,
    sq = 0;
  for (const v of frame) {
    sum += v;
    sq += v * v;
  }
  const mean = sum / frame.length;
  return Math.sqrt(sq / frame.length - mean * mean) < 12;
}
function wallCheck(request, dx, dy, before, beforeLive) {
  const k = dirOf(dx, dy);
  if (!k || !before || Math.max(Math.abs(dx), Math.abs(dy)) < 4) return;
  if (plain(before)) return;
  setTimeout(() => {
    if (request !== bridgeRequest) return;
    // Stop and retry both advance the token: discard, don't count a strike.
    if (!liveOn || liveToken !== beforeLive) return;
    const after = liveFrame();
    if (!after) return;
    const { blocked, strikes } = request;
    if (!lim.same(lim.diff(before, after), liveNoise)) {
      strikes[k] = 0; // it moved: no wall here
      return;
    }
    if (++strikes[k] < 2) return;
    strikes[k] = 0;
    blocked[k] = true;
    if (limits) {
      // a confirmed wall pins that end of the range where the estimate is now
      const shift = {
        r: pan - limits.panMax,
        l: pan - limits.panMin,
        u: tilt - limits.tiltMax,
        d: tilt - limits.tiltMin,
      }[k];
      if (k === 'r' || k === 'l') {
        limits.panMin += shift;
        limits.panMax += shift;
      } else {
        limits.tiltMin += shift;
        limits.tiltMax += shift;
      }
    }
    showPose();
    setStatus(
      `${glass.line('wall')} Two moves and the picture didn't change (estimated).`,
    );
  }, TRAVEL_MS + 1500);
}
// The measured range keeps its width; if the estimate goes past an end and the
// camera still moved, the range was off, so slide it to fit.
function shiftRangeToFit(limits, pan, tilt) {
  if (!limits) return;
  if (pan > limits.panMax) {
    const d = pan - limits.panMax;
    limits.panMin += d;
    limits.panMax += d;
  } else if (pan < limits.panMin) {
    const d = pan - limits.panMin;
    limits.panMin += d;
    limits.panMax += d;
  }
  if (tilt > limits.tiltMax) {
    const d = tilt - limits.tiltMax;
    limits.tiltMin += d;
    limits.tiltMax += d;
  } else if (tilt < limits.tiltMin) {
    const d = tilt - limits.tiltMin;
    limits.tiltMin += d;
    limits.tiltMax += d;
  }
}

// Hold a control: one step now, then one more every STEP_MS until released. Moves queue in the camera
// and a stop does not cancel them, so steps stay small and nothing is sent after the release.
let holdTimer = 0;
function holdStart(dx, dy) {
  holdStop();
  move(dx, dy);
  holdTimer = setInterval(() => {
    const [rx, ry] = room(dx, dy);
    if (!rx && !ry) return holdStop(); // at the wall: stop sending
    move(dx, dy, true);
  }, STEP_MS);
}
function holdStop() {
  clearInterval(holdTimer);
  holdTimer = 0;
}
$('stage')
  .querySelector('.pad')
  .addEventListener('pointerdown', (e) => e.stopPropagation());
for (const b of pads) {
  const vec = () => [
    Math.sign(+b.dataset.dx) * stepSize(),
    Math.sign(+b.dataset.dy) * stepSize(),
  ];
  b.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || b.disabled || !aimReady()) return;
    b.setPointerCapture(e.pointerId);
    holdStart(...vec());
  });
  for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture'])
    b.addEventListener(ev, holdStop);
  // A Space press that starts on a pending (aria-disabled) arrow must not nudge on release, even if
  // the reply lands while Space is still down: the operator never pressed it while it was available.
  let spoiledSpace = false;
  b.addEventListener('keydown', (e) => {
    if (!e.repeat) spoiledSpace = e.key === ' ' && b.ariaDisabled === 'true';
    if (spoiledSpace && e.key === ' ') e.preventDefault();
  });
  b.addEventListener('keyup', (e) => {
    if (e.key !== ' ' || !spoiledSpace) return;
    e.preventDefault();
    // The browser may still synthesize the click after this listener; let it see the flag.
    setTimeout(() => (spoiledSpace = false));
  });
  b.addEventListener('blur', () => (spoiledSpace = false));
  // Keyboard activation (Enter or Space on a focused arrow) has no pointer: one step.
  b.addEventListener('click', (e) => {
    if (e.detail === 0 && !spoiledSpace) move(...vec());
  });
}
const keys = {
  ArrowUp: [0, 1],
  ArrowDown: [0, -1],
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
};
let heldKey = null;
document.addEventListener('keydown', (e) => {
  // A modifier joining a held arrow ends the hold; the browser keeps the chord.
  if ((e.altKey || e.ctrlKey || e.metaKey) && heldKey) {
    heldKey = null;
    holdStop();
  }
  if (
    e.defaultPrevented ||
    e.altKey ||
    e.ctrlKey ||
    e.metaKey ||
    sphereView?.isOpen || // the panorama owns the arrows, modified or not (Q1354)
    !$('grid').hidden || // All shots covers the camera even when focus leaves the grid.
    !aimReady() ||
    !keys[e.key] ||
    ['INPUT', 'BUTTON', 'SELECT', 'TEXTAREA'].includes(e.target.tagName)
  )
    return;
  e.preventDefault();
  if (e.repeat || heldKey) return; // the page repeats on its own timer
  heldKey = e.key;
  holdStart(keys[e.key][0] * stepSize(), keys[e.key][1] * stepSize());
});
document.addEventListener('keyup', (e) => {
  if (e.key !== heldKey) return;
  heldKey = null;
  holdStop();
});
addEventListener('blur', () => {
  heldKey = null;
  holdStop();
});

// Set by the camera model below: drops a drag still held on the model (Q1364).
// With lineEnded, it only lets go of the pointer: the caller ends the steps.
let dropModelDrag = () => {};
// Dragging the camera model turns it in real time (the model follows the pointer). On release the
// camera is sent toward that orientation as small queued steps, one a second; the model is amber from
// then until the estimated arrival (the last step sent, plus a guess at its travel time).
let aimRun = 0; // a new drag cancels the steps still waiting to be sent
// Cancel unsent steps without leaving their target marked as moving. A trip
// already accepted by the bridge keeps its own physical guard and animation.
function cancelAim(request = bridgeRequest) {
  aimRun++;
  if (!request?.trip) {
    aim = null;
    scene?.setMoving(false);
  }
}
// A held key, pointer or Sweep may still have work queued when the line changes.
function leaveAimSession() {
  dropModelDrag(true); // a drag held across Jack out ends with its line (Q1378)
  clearTimeout(bridgeRequest?.shotAimRetryTimer);
  scanGeneration++;
  cancelAim();
  bridgeRequest?.trip?.controller.abort();
  holdStop();
  heldKey = null;
  stopSurvey();
  findRun?.controller.abort();
  stripController?.abort();
  cancelSweep();
  if (sweeping) {
    sweeping = false;
    sphereView?.setSweeping(false);
    sphereView?.note('Sweep stopped.');
  }
}
async function aimTo(tp, tt, fast, recallRun, arrived) {
  if (!aimReady()) return;
  const me = recallRun ?? ++aimRun;
  const request = bridgeRequest;
  const current = () => request === bridgeRequest && connected && me === aimRun;
  stopSurvey();
  if (limits) {
    tp = Math.max(limits.panMin, Math.min(limits.panMax, tp));
    tt = Math.max(limits.tiltMin, Math.min(limits.tiltMax, tt));
  }
  let rx = tp - pan,
    ry = tt - tilt;
  const st = stepSize();
  if (fast && Math.max(Math.abs(rx), Math.abs(ry)) > st)
    return travel(
      Math.round(rx),
      Math.round(ry),
      me,
      false,
      current,
      undefined,
      Infinity,
      undefined,
      arrived,
    );
  const cl = (n) => Math.max(-st, Math.min(st, n));
  if (Math.abs(rx) < st / 2 && Math.abs(ry) < st / 2) {
    aim = null;
    scene?.setMoving(false);
    return showPose();
  }
  aim = { p: pan + rx, t: tilt + ry };
  scene?.setMoving(true);
  showPose();
  setStatus(glass.line('moveStart'));
  while ((Math.abs(rx) >= st / 2 || Math.abs(ry) >= st / 2) && current()) {
    const sx = Math.abs(rx) >= st / 2 ? cl(rx) : 0,
      sy = Math.abs(ry) >= st / 2 ? cl(ry) : 0;
    while (current() && Date.now() - lastMove < 1100)
      await new Promise((r) => setTimeout(r, 100));
    if (!current()) return;
    if (!(await move(sx, sy, true, recallRun !== undefined))) break;
    if (!current()) return;
    rx -= sx;
    ry -= sy;
    if (Math.abs(rx) >= st / 2 || Math.abs(ry) >= st / 2)
      await new Promise((r) => setTimeout(r, 50));
  }
  if (!current()) return;
  await new Promise((r) => setTimeout(r, TRAVEL_MS)); // the last queued step arrives
  if (!current()) return;
  aim = null;
  scene?.setMoving(false);
  showPose();
  setStatus(glass.line('moveDone'));
}
// A move whose reply was lost leaves the pose unknown until a Jack in checks
// it. Jack out before releasing a trip so no waiter can select a false pose.
function showUnconfirmed(request, message) {
  if (request.pose === bridgeRequest?.pose) {
    atSlot = 0;
    setConnectionState('disconnected');
    closeGrid();
    $('pose').textContent = 'Position unknown';
    setStatus(
      `${message} Position unknown. Wait for the camera to stop, then Jack in and verify its aim.`,
      true,
    );
  } else if (!bridgeRequest && request === poseRequest) {
    // Jacked out before the reply was lost: the offline display still
    // shows this pose, so drop its numbers instead of a stale guess.
    atSlot = 0;
    renderKeys();
    $('pose').textContent = 'Position unknown';
  }
}
// Q1277: a pending Jack-in to the same address checks an older request's
// unresolved nudge itself once its own status succeeds, so that older request
// must not flatline it. Only the page's owner (or the offline display) reports.
function showUnconfirmedMove(request, message) {
  const now = bridgeRequest;
  if (now && now !== request && now.pose === request.pose && !now.movesChecked)
    return;
  showUnconfirmed(request, message);
}
class UnconfirmedMove extends Error {}
const validMoveReceipt = (receipt) =>
  !!receipt && Number.isFinite(receipt.dx) && Number.isFinite(receipt.dy);
// Nudges this page is still waiting on. Their own reply or failure settles them.
// Each maps to { checking, settled }: `checking` once its reply was lost and it
// is asking the bridge; `settled` resolves after it leaves this map (Q1277).
const movesInFlight = new Map();
// Strip receipts confirm a command, but only the comparison picture can
// establish its displacement. Keep it separate from moves ready to settle.
function closeMove(state, attempt, receipt) {
  const strip = state.stripSteps.find((step) => step.attempt === attempt);
  if (strip) {
    if (receipt)
      Object.assign(strip, {
        dx: receipt.dx,
        dy: receipt.dy,
        ticket: receipt.ticket,
        boot: receipt.boot,
      });
    else state.stripSteps = state.stripSteps.filter((step) => step !== strip);
  }
  // This ID has its definitive answer: remove it from the shared record too.
  state.closedMoves ??= new Set();
  state.closedMoves.add(attempt);
  if (state.closedMoves.size > 256)
    state.closedMoves.delete(state.closedMoves.values().next().value);
  state.pendingMoves.delete(attempt);
  // Keep the separate journal entry recoverable through the handoff to the
  // serialized pose cache. A departing tab can disappear while waiting for
  // the lock; its successor must still be able to look up this attempt.
  withAimCacheLock(state, () => {
    writeCachedPose(state);
    store.remove(journalPrefix(state.key) + attempt);
  });
  state.moveReplies?.delete(attempt);
  if (bridgeRequest?.pose === state) {
    updateAimControls();
    if (bridgeRequest.ready && bridgeRequest.aimUnknown) showPoseLabel();
  }
  return strip;
}
// Q1227: every tracked nudge carries a movement ID that the bridge journals
// with its accepted displacement and ticket. The ID is cached before sending,
// so a lost or failed reply (or a reload) is looked up instead of guessed.
// Resolves with the receipt. Throws with a status when the bridge refused the
// nudge before moving, or UnconfirmedMove while the outcome is unknown.
async function trackedMove(request, dx, dy, stripStep, signal) {
  const state = request.pose;
  const backlog = receiptProblem(state);
  if (backlog) throw new Error(backlog);
  const attempt = crypto.getRandomValues(new Uint32Array(4)).join('-');
  (state.moveReplies ??= new Set()).add(attempt);
  updateAimControls();
  let reserved = false;
  try {
    // Only admission holds the lock. Other tabs can reserve the next slot
    // while this tab is still waiting for its movement receipt.
    await withBrowserWriteLock(journalPrefix(state.key), () => {
      if (pendingIds(state, readCachedAim(state.key)).length >= 64)
        throw new Error(
          'The pending nudge journal is full. Reload to reconcile pending moves.',
        );
      // A failed reservation must never send a move without a recovery ID.
      localStorage.setItem(journalPrefix(state.key) + attempt, '1');
      reserved = true;
      if (stripStep) {
        Object.assign(stripStep, { attempt, dx, dy });
        state.stripSteps.push(stripStep);
        // Steps this tab sent are its own to clear from the shared cache.
        state.knownSteps ??= new Set();
        state.knownSteps.add(attempt);
        if (state.knownSteps.size > 256)
          state.knownSteps.delete(state.knownSteps.values().next().value);
      }
      state.pendingMoves.add(attempt);
      writeCachedPose(state);
    });
    if (request !== bridgeRequest || signal?.aborted)
      throw new DOMException('Stopped', 'AbortError');
  } catch (error) {
    if (reserved) closeMove(state, attempt);
    else {
      state.moveReplies.delete(attempt);
      if (bridgeRequest?.pose === state) updateAimControls();
    }
    throw error;
  }
  // Keep ownership through reconciliation so Jack in cannot apply it twice.
  let settle;
  const flight = {
    checking: false,
    settled: new Promise((resolve) => (settle = resolve)),
  };
  movesInFlight.set(attempt, flight);
  try {
    return await moveReceipt(request, flight, attempt, dx, dy, !!stripStep);
  } finally {
    movesInFlight.delete(attempt);
    settle();
  }
}
async function moveReceipt(request, flight, attempt, dx, dy, unmeasured) {
  const state = request.pose;
  let receipt, failure;
  try {
    receipt = await bridgeJson('/api/move', {
      method: 'POST',
      // A Strip scan step stays unmeasured on the bridge until a picture
      // measures it, so other tabs and devices see it too (Q1460).
      body: JSON.stringify({
        dx,
        dy,
        speed: 100,
        trackAim: true,
        attempt,
        ...(unmeasured && { unmeasured: true }),
      }),
    });
  } catch (e) {
    if (e.status >= 400 && e.status < 500) {
      closeMove(state, attempt);
      throw e;
    }
    // The reply was lost or unreadable: the camera may have moved.
    failure = e.message;
    // A timeout or server error may hide a dispatched move. Keep its pose
    // controls fenced through reconciliation; a lost connection follows the
    // existing receipt-retry path.
    if (!(e instanceof BridgeTimeout) && !(e.status >= 500)) {
      state.moveReplies.delete(attempt);
      if (bridgeRequest?.pose === state) updateAimControls();
    }
  }
  if (!validMoveReceipt(receipt)) {
    // Another address took over: its next Jack in here checks this attempt.
    if (bridgeRequest?.pose !== state)
      throw new UnconfirmedMove('Nudge reply lost.');
    // The retries belong to the Jack-in that sent the nudge. A newer Jack-in
    // to this address takes the ID over only after its own handshake checked
    // its pending nudges; until then it checks this one itself (Q1277).
    flight.checking = true;
    receipt = await reconcileMove(
      attempt,
      4,
      () =>
        request === bridgeRequest
          ? request
          : bridgeRequest?.pose === state && bridgeRequest.movesChecked
            ? bridgeRequest
            : null,
      request.handshake.signal,
    );
  }
  closeMove(state, attempt, receipt);
  if (!receipt)
    throw new Error(failure || 'the nudge never reached the camera');
  return { ...receipt, attempt };
}
// Asks the bridge what became of a movement ID. A null receipt is definitive
// only if the outcome is not unknown; the bridge also fences late dispatch.
// `owner` returns the request allowed to ask right now, or null. It is checked
// after every wait, and each ask uses that request's own address and token, so
// a Forget or another bridge's Jack-in during a retry delay sends nothing
// (Q1247). There is no default owner: any request sharing the pose would
// inherit the retries and their failure (Q1277).
async function reconcileMove(attempt, tries, owner, wake) {
  let status;
  for (let i = 0; i < tries; i++) {
    if (i) {
      // A newer Jack-in wakes a superseded owner so it hands the ID over at
      // once; any other wake keeps the full delay (Q1277).
      const before = owner();
      if (!before) break;
      if (!wake?.aborted)
        await new Promise((resolve) => {
          const done = () => {
            clearTimeout(timer);
            wake?.removeEventListener('abort', done);
            resolve();
          };
          const timer = setTimeout(done, 1100);
          wake?.addEventListener('abort', done);
        });
      if (wake?.aborted && owner() === before) await sleep(1100);
    }
    const via = owner();
    if (!via) break;
    try {
      const result = await bridgeJson(
        '/api/move/reconcile',
        { method: 'POST', body: JSON.stringify({ attempt }) },
        5000,
        via,
      );
      if (
        result &&
        result.outcome !== 'unknown' &&
        (result.receipt === null || validMoveReceipt(result.receipt))
      )
        return result.receipt;
      break;
    } catch (e) {
      status = e.status;
      // Wait out the bridge's movement guard; anything else is final.
      if (e.status >= 400 && e.status !== 429) break;
    }
  }
  // Not `status`: a retry on 429 must never resend an unconfirmed nudge.
  throw Object.assign(new UnconfirmedMove('Nudge reply lost.'), {
    bridgeStatus: status,
  });
}
// Keep reading an acknowledgment across survey cancellation or a bridge switch:
// an accepted displacement still belongs to the bridge that moved.
class UnconfirmedTravel extends Error {}
// An accepted travel must report its displacement and duration (Q1183). A
// reply missing either cannot place the camera, so it is treated like a lost
// reply: keep the last finite pose and reconcile the attempt on Jack in.
const validTravelReceipt = (receipt) =>
  !!receipt &&
  Number.isFinite(receipt.dx) &&
  Number.isFinite(receipt.dy) &&
  Number.isFinite(receipt.ms) &&
  receipt.ms >= 0;
async function travelReply(dx, dy, attempt, expires, expectedAim) {
  const { pose, sharedAim } = bridgeRequest;
  const origin = movementOrigin(pose);
  const body = { dx, dy, trackAim: true, attempt, expectedAim };
  if (
    (sharedAim?.pan == null && origin.pan) ||
    (sharedAim?.tilt == null && origin.tilt)
  )
    body.origin = origin;
  let receipt;
  try {
    receipt = await bridgeJson(
      '/api/travel',
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
      Math.min(8000, expires - Date.now()),
    );
  } catch (e) {
    if (e.status >= 400 && e.status < 500) throw e;
    throw new UnconfirmedTravel(
      e instanceof BridgeTimeout
        ? 'Travel reply timed out.'
        : 'Travel reply lost.',
      { cause: e },
    );
  }
  if (!validTravelReceipt(receipt))
    throw new UnconfirmedTravel('Travel reply incomplete.');
  return receipt;
}
// Reconnects inherit the bridge's physical guard, including trips whose original
// page no longer exists. Only a fresh bridge read can release this guard.
function resumeTrip(request, active) {
  const trip = {
    p: pan,
    t: tilt,
    controller: new AbortController(),
  };
  let finishTrip, timer;
  const retiredBoots = new Set();
  trip.finished = new Promise((resolve) => (finishTrip = resolve));
  request.trip = aim = trip;
  const current = () =>
    request === bridgeRequest && !trip.controller.signal.aborted;
  trip.controller.signal.addEventListener('abort', () => {
    clearTimeout(timer);
    finishTrip();
  });
  const wait = (remainingMs) => {
    timer = setTimeout(check, Math.min(remainingMs ?? 250, 1000));
  };
  const check = async () => {
    if (!current()) return;
    try {
      const before = cachedBoot(request.pose);
      // The peer may have replaced the run before this poll even started.
      if (
        before !== undefined &&
        request.sharedAim?.boot !== undefined &&
        request.sharedAim.boot !== before
      )
        retiredBoots.add(request.sharedAim.boot);
      const shared = await bridgeJson('/api/aim');
      if (!current()) return;
      // The poll can outlive this bridge run just like a reconnect read.
      // Keep the trip guard until another bounded poll checks the live run.
      if (
        retiredReply(request.pose, before, shared) ||
        retiredBoots.has(shared?.boot)
      ) {
        retiredBoots.add(shared?.boot);
        wait(250);
        return;
      }
      if (shared.trip) {
        // Before acknowledgment the trip has an ID but aim is still its origin.
        // Adopt the committed estimate as soon as the bridge times the trip.
        if (
          Number.isFinite(shared.trip.remainingMs) &&
          (active.remainingMs == null ||
            active.travelId !== shared.trip.travelId)
        ) {
          reconcileAim(request, shared, before);
          trip.p = pan;
          trip.t = tilt;
          cachePose(request.pose);
          showPose(true, false);
        }
        active = shared.trip;
        wait(shared.trip.remainingMs);
        return;
      }
      reconcileAim(request, shared, before);
      delete request.trip;
      if (aim === trip) aim = null;
      finishTrip();
      scene?.arrive();
      scene?.setMoving(false);
      showPose(true);
      updateAimControls();
      // A manual transit snapshot can consume the startup obligation. Always
      // request a fresh destination frame once the recovered trip settles.
      request.arrivalRefreshSignal = request.snapshotController.signal;
      if (request.snapshotReady) scheduleSnapshot(300);
    } catch {
      if (current()) wait(1000);
    }
  };
  wait(active.remainingMs);
}

// A travel move: one long step at full speed (re-center, saved shots). The
// camera can't stop it once sent, so nothing else moves until it should have
// arrived (the bridge's estimate of the trip).
// Report arrival separately from refusal or cancellation so a scan can count its stops.
// arrived: called once motion has settled at the target, before the frame read.
async function travel(
  dx,
  dy,
  me,
  quiet,
  current = () => me === aimRun,
  signal,
  expires = Infinity,
  surveyStop,
  arrived,
) {
  const request = bridgeRequest;
  const belongs = current;
  current = () => request === bridgeRequest && connected && belongs();
  if (!aimReady() || finding) return { reached: false };
  const backlog = receiptProblem(request.pose);
  if (backlog) return { reached: false, error: backlog };
  if (!dx && !dy) return { reached: false }; // already there (the bridge refuses an empty move)
  const targetPan = surveyStop?.pan ?? pan + dx,
    targetTilt = surveyStop?.tilt ?? tilt + dy;
  while (current() && Date.now() - lastMove < 1100)
    await new Promise((r) => setTimeout(r, 100));
  if (!current()) return { reached: false };
  if (Date.now() >= expires)
    return { reached: false, error: 'the camera took too long' };
  // The pose can become lost while this stop waited for its pacing interval:
  // a travel from it would land off the shot (Q1478).
  if (surveyStop && poseLost(request))
    return { reached: false, error: 'the position is unmeasured' };
  let expectedAim;
  if (surveyStop) {
    if (hasPeerMove(request.pose)) return { reached: false, conflict: true };
    // A conflicting aim save may have changed the range or the origin
    // while this stop waited for the previous move's pacing interval.
    if (beyondLimits(targetPan, targetTilt))
      return { reached: false, error: excludedShot };
    dx = Math.round(targetPan - pan);
    dy = Math.round(targetTilt - tilt);
    if (!dx && !dy) return { reached: true };
    expectedAim = {
      boot: request.sharedAim?.boot,
      revision: request.sharedAim?.revision,
      issued: request.sharedAim?.issued,
      accountedMoves: request.sharedAim?.openMoves ?? [],
    };
  }
  // The bridge that took the trip owns its displacement even if the run that
  // asked for it is cancelled (a survey whose grid was closed): a trip the
  // bridge accepted still happens (Q757).
  // Only this connection can control its trip animation and timing.
  const mine = () => request === poseRequest;
  const trip = {
    // The bridge supplies the target displacement when it accepts the move.
    p: pan,
    t: tilt,
    controller: new AbortController(),
  };
  const attempt = crypto.getRandomValues(new Uint32Array(4)).join('-');
  let finishTrip;
  trip.finished = new Promise((resolve) => (finishTrip = resolve));
  request.trip = aim = trip;
  const stop = () => trip.controller.abort();
  signal?.addEventListener('abort', stop);
  if (signal?.aborted) stop();
  let accepted = false,
    ceiling;
  // Physical travel belongs to the connection, independently of the survey
  // that requested it. Cancellation stops reads, never the accepted move.
  const release = () => {
    finishTrip();
    clearTimeout(ceiling);
    if (request.trip === trip) delete request.trip;
    if (mine() && aim === trip) {
      aim = null;
      scene?.arrive();
      scene?.setMoving(false);
      showPose();
    }
    if (request === bridgeRequest) {
      updateAimControls();
      scheduleInitialSnapshot();
    }
  };
  updateAimControls();
  scene?.setMoving(true);
  showPose(false, false);
  if (!quiet) setStatus(glass.line('moveStart'));
  try {
    const receipt = await travelReply(dx, dy, attempt, expires, expectedAim);
    const { dx: acceptedDx, dy: acceptedDy, ms, travelId } = receipt;
    acceptMovement(request, { ...receipt, attempt });
    // An accepted trip moves the camera even when the run that asked for it
    // was canceled: a shot it left is no longer current (Q1381).
    if (
      request === bridgeRequest &&
      atSlot &&
      !atShotLocation(shots[atSlot - 1] ?? CENTER)
    ) {
      atSlot = 0;
      renderKeys();
    }
    if (!current() && !mine()) return { reached: false };
    const sentAt = Date.now();
    if (surveyStop) expires = surveyStop.extend(sentAt + ms);
    accepted = true;
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      request.settledTravelId = travelId;
      release();
      if (request === bridgeRequest && connected && (!signal || current())) {
        lastMove = Date.now();
        api('/api/travel/done', {
          method: 'POST',
          body: JSON.stringify({ travelId }),
        }).catch(() => {});
      }
    };
    ceiling = setTimeout(settle, ms);
    lastMove = Date.now() + ms - 1100;
    trip.p = pan;
    trip.t = tilt;
    request.blocked = {};
    request.strikes = { l: 0, r: 0, u: 0, d: 0 };
    // A Sweep stop cancels its next position. This connection still observes
    // the accepted trip and tells the bridge when it settles. A survey with
    // its own abort signal can stop probing and let the ceiling release it.
    const tracking = () =>
      request === bridgeRequest &&
      connected &&
      (request.trip === trip || (settled && !request.trip)) &&
      (!signal || current());
    if (!tracking()) {
      // Even a late acknowledgment keeps the moving guard until its ceiling.
      showPose();
      return { reached: false };
    }
    const k = degPer(),
      kt = degPerTilt(),
      units = tripUnits(acceptedDx, acceptedDy);
    scene?.travel(
      Math.max(-175, Math.min(175, pan * k)),
      Math.max(-60, Math.min(60, tilt * kt)),
      units * msPerUnit + 250,
    );
    foley.servo(Math.min(4, ms / 1000));
    showPose();
    const settledAt = await waitArrival(
      sentAt + ms,
      tracking,
      trip.controller.signal,
      expires,
    );
    if (!settled && !tracking()) return { reached: false };
    settle();
    learnSpeed(units, settledAt ? settledAt - sentAt : 0);
    if (!current()) return { reached: false };
    if (pan !== targetPan || tilt !== targetTilt) {
      const error = 'the camera stopped short of the requested position';
      if (!quiet) setStatus(`Move incomplete: ${error}.`, true);
      return { reached: false, error };
    }
    if (quiet) return { reached: true };
    // Motion is over: publish the settled destination now, not when the
    // frame read finishes or times out (Q1328).
    arrived?.();
    if (liveOn) {
      // The live picture is already current.
      setStatus(glass.line('moveDone'));
      return { reached: true };
    }
    setStatus('Arrived. Refreshing the frame.');
    const refresh = await snapshot(true, true, { afterArrival: true });
    if (!current()) return { reached: false };
    // Only the current display owner reports a refresh outcome. A read that
    // a newer snapshot, Tape, Live or scan superseded returns false and must
    // not overwrite that owner's status, even when it settles later (Q1327).
    // A failed read has already said why. No read started: report arrival.
    if (refresh === undefined || refresh?.captured === true)
      setStatus(glass.line('moveDone'));
    return { reached: true };
  } catch (e) {
    if (e instanceof UnconfirmedTravel) {
      // End the recall without guessing whether the camera accepted the move.
      // Jack out before releasing the trip so no waiter can select a false pose.
      request.pose.travelUnconfirmed = attempt;
      cachePose(request.pose);
      showUnconfirmed(request, e.message);
    } else if (current() && !surveyStop) {
      // A survey reports the failed slots with its own bounded detail.
      setStatus(`Lost the angle. Move failed: ${e.message}`, true);
    }
    return { reached: false, error: e.message, conflict: e.status === 409 };
  } finally {
    signal?.removeEventListener('abort', stop);
    if (!accepted) release();
  }
}

// The trip estimate is only a ceiling. Watch for arrival instead: small
// frames (the live picture, or the camera's quick sub-stream snapshot) until
// two detailed frames in a row match. A blank view cannot establish arrival.
async function probeFrame(signal, expires, current, live) {
  if (!current()) throw new Error('stopped');
  if (liveOn) {
    // Only a frame the stream presented since the previous look counts. An
    // ended, paused or stalled video keeps showing a stale picture (Q1211).
    const v = $('video'),
      at = v.ended || v.paused ? NaN : v.currentTime;
    if (!(at > live.at)) return null;
    live.at = at;
    return liveFrame();
  }
  try {
    return await surveyPicture(
      '/api/snapshot.jpg?profile=p1',
      signal,
      expires,
      current,
      (bmp) => lim.gray(bmp),
    );
  } catch (e) {
    if (signal.aborted || !current() || Date.now() >= expires) throw e;
    return null;
  }
}
async function waitArrival(end, current, signal, expires) {
  const deadline = Math.min(end, expires);
  const nap = (t) => new Promise((r) => setTimeout(r, t));
  // Live frames must be newer than the acknowledgment.
  const live = { at: $('video').currentTime };
  const probe = async () => {
    try {
      return await probeFrame(
        signal,
        Math.min(deadline, Date.now() + SURVEY_SHOT_MS),
        current,
        live,
      );
    } catch (e) {
      // Reaching the trip ceiling settles the estimate; reaching a survey's
      // earlier deadline fails that stop and leaves physical travel guarded.
      if (current() && !signal.aborted && end <= Date.now()) return null;
      throw e;
    }
  };
  await nap(Math.min(500, Math.max(0, deadline - Date.now())));
  if (!current()) return 0;
  if (Date.now() >= deadline) {
    if (expires < end) throw new Error('the camera took too long');
    return 0;
  }
  let prevAt = Date.now(),
    prev = await probe();
  if (!current()) return 0;
  while (Date.now() < end && current()) {
    await nap(Math.min(liveOn ? 300 : 150, Math.max(0, deadline - Date.now())));
    if (!current()) return 0;
    if (Date.now() >= deadline) {
      if (expires < end) throw new Error('the camera took too long');
      return 0;
    }
    const at = Date.now(),
      cur = await probe();
    if (!current()) return 0;
    if (
      prev &&
      cur &&
      lim.same(lim.diff(prev, cur), liveNoise) &&
      lim.hasDetail(prev) &&
      lim.hasDetail(cur)
    )
      return prevAt;
    prev = cur;
    prevAt = at;
  }
  return 0; // not seen: no picture, or the estimate ran out
}
// How fast the neck really travels, learned from trips that were seen to
// settle (milliseconds per move unit), so the model and its target ring
// predict the arrival. Remembered in this browser.
const tripUnits = (dx, dy) =>
  Math.max(Math.abs(dx), Math.abs(dy)) +
  Math.min(Math.abs(dx), Math.abs(dy)) / 2;
let msPerUnit = Number(store.get('gm-travel-mspu', 20)) || 20;
function learnSpeed(units, took) {
  if (!took || units < 30) return;
  const m = Math.min(100, Math.max(3, (took - 250) / units));
  msPerUnit = Math.round((msPerUnit * 0.6 + m * 0.4) * 10) / 10;
  store.set('gm-travel-mspu', msPerUnit);
}

// Saved shots: nine numbered slots like a camera controller's preset keypad.
// A number goes to that shot (pan, tilt and zoom); SET, then a number, saves
// the current view there. Keys: 1 to 9 (number row or numpad), S for SET.
// Kept on the bridge so agents and other browsers share them.
var shots = Array(MAX_SHOTS).fill(null);
var setting = false;
var atSlot = 0;
function renderKeys(verifiedShots = false) {
  const box = $('keys');
  if (!box) return;
  box.classList.toggle('setting', setting);
  box.classList.toggle('names', keyLabel === 'names');
  box.classList.toggle('pics', keyLabel === 'pics');
  $('keySet').setAttribute('aria-pressed', String(setting));
  const ready = connected && bridgeRequest?.ready && bridgeRequest?.shotsReady;
  $('keySet').disabled = !ready;
  const slotsDisabled = !ready || !!bridgeRequest?.picsRefreshing;
  $('keyAll').disabled = slotsDisabled || !!bridgeRequest?.readingSlot;
  for (const b of box.querySelectorAll('[data-slot]')) {
    const n = +b.dataset.slot,
      s = shots?.[n - 1];
    b.disabled =
      slotsDisabled || (!setting && bridgeRequest?.readingSlot === n);
    b.classList.toggle('has', !!s);
    b.style.backgroundImage =
      keyLabel === 'pics' && shotPics?.[n]?.u ? `url(${shotPics[n].u})` : '';
    b.classList.toggle('at', n === atSlot);
    if (n === atSlot) b.setAttribute('aria-current', 'location');
    else b.removeAttribute('aria-current');
    const name = s?.name ?? 'center';
    const caption = setting ? 'save here' : name;
    const what = s ? name : 'center (empty)';
    b.querySelector('span').textContent = caption;
    b.title = `${n}: ${what}`;
    const action = setting
      ? `save this view as shot ${n} (${what})`
      : `go to shot ${n}${s ? '' : ' (empty)'}`;
    b.setAttribute('aria-label', `${n} ${caption}: ${action}`);
  }
  renderNaming(verifiedShots);
}
const SHOT_READ_TIMEOUT_MS = 5000;
const SHOTS_REPAIR =
  'Repair shots.json on the bridge to contain at most nine valid saved shots.';
// A file over the bridge's byte limit can hold a valid list padded with
// whitespace, so slot-count advice can't repair it (Q1208).
const SHOTS_TOO_LARGE =
  'Repair shots.json on the bridge: the file is too large; compact it to 16 KiB or less.';
const shotsRepair = (error) =>
  typeof error === 'string' && error.includes('file too large')
    ? SHOTS_TOO_LARGE
    : SHOTS_REPAIR;
const SHOTS_UNAVAILABLE = 'Saved shots could not be loaded.';
// Shared by the startup and peer reads so both show the bridge's repair
// advice (Q1318). The caller's timeout bounds the error body read.
async function shotsReadProblem(r) {
  if (r.status !== 409 && r.status !== 503) return SHOTS_UNAVAILABLE;
  const error = await r.json().then(
    (body) => body?.error,
    () => null,
  );
  return r.status === 409 ||
    (typeof error === 'string' && error.startsWith('Repair shots.json'))
    ? shotsRepair(error)
    : SHOTS_UNAVAILABLE;
}
function shotsTokenExpired() {
  setConnectionState('disconnected');
  setStatus(
    'Bridge token expired. Reauthenticate in Uplink, then Jack in again.',
    true,
  );
}
function showShotsRetry(problem, delay) {
  $('shotsLoadStatus').textContent =
    `${problem} Retrying in ${delay / 1000} second${delay === 1000 ? '' : 's'}.`;
  $('shotsLoadStatus').hidden = false;
}
async function loadShots(request, retryDelay = 1000) {
  if (request !== bridgeRequest || !connected) return;
  request.knownShotEdits ??= Array.from({ length: MAX_SHOTS }, (_, i) =>
    JSON.stringify(readEdit(picsKey(), i + 1)),
  );
  // The connection owns the whole read, including JSON that stalls after
  // headers. Expiry aborts the HTTP request and follows the usual backoff.
  const controller = (request.shotsController = new AbortController());
  let timeout;
  let problem = SHOTS_UNAVAILABLE;
  try {
    // Fence saves an earlier connection or page load never settled before
    // this one can edit or trust the list (Q1194).
    if (!(await settleShotWrites())) {
      problem = 'Waiting for the bridge to settle an earlier save.';
      throw new Error(problem);
    }
    if (request !== bridgeRequest) return;
    timeout = setTimeout(() => controller.abort(), SHOT_READ_TIMEOUT_MS);
    const r = await api('/api/shots', { signal: controller.signal });
    if (request !== bridgeRequest) return;
    if (r.status === 401) return shotsTokenExpired();
    if (!r.ok) {
      problem = await shotsReadProblem(r);
      throw new Error('saved shots unavailable');
    }
    const list = await r.json();
    if (request !== bridgeRequest) return;
    if (!validSavedShots(list)) {
      problem = SHOTS_REPAIR;
      throw new Error(problem);
    }
    shots = Array.from({ length: MAX_SHOTS }, (_, i) => list[i] ?? null);
    request.savedShots = shots.slice();
    request.shotsReady = true;
    loadShotPics();
    $('shotsLoadStatus').hidden = true;
  } catch {
    if (request !== bridgeRequest) return;
    // Keep edits gated until the shared list is known: saving an empty
    // fallback would overwrite other slots. Retry transient failures without
    // requiring a reconnect; explain failures beside the disabled keys.
    showShotsRetry(problem, retryDelay);
    request.shotsRetryTimer = setTimeout(
      () => loadShots(request, Math.min(retryDelay * 2, 30000)),
      retryDelay,
    );
  } finally {
    clearTimeout(timeout);
    // Release unread error bodies too, including an unauthorized response.
    controller.abort();
    request.shotsController = null;
  }
  renderKeys();
}
// Each slot write carries an id, so after a timeout the page can settle what
// happened: the bridge either applied it already or will refuse it (Q875).
// Until the bridge gives that answer, the id stays on this tab's unsettled
// list for its bridge, across reconnects and reloads, and is abandoned before
// any newer slot write is sent, so a late copy can't land after it (Q1194).
const unsettledShotWrites = new Map();
const unsettledKey = (address) => 'gm-shotwrites:' + address;
function unsettledWrites(address) {
  let ids = unsettledShotWrites.get(address);
  if (!ids) {
    ids = new Set();
    try {
      const saved = JSON.parse(sessionStorage.getItem(unsettledKey(address)));
      if (Array.isArray(saved))
        for (const id of saved)
          if (typeof id === 'string' && /^[\w-]{1,64}$/.test(id)) ids.add(id);
    } catch {
      /* unreadable or unavailable: this tab's memory only */
    }
    unsettledShotWrites.set(address, ids);
  }
  return ids;
}
function markUnsettled(address, id, open) {
  const ids = unsettledWrites(address);
  if (open) ids.add(id);
  else ids.delete(id);
  try {
    if (ids.size)
      sessionStorage.setItem(unsettledKey(address), JSON.stringify([...ids]));
    else sessionStorage.removeItem(unsettledKey(address));
  } catch {
    /* private window: this tab's memory only */
  }
}
// A frame-backed slot write carries its capture's pose stamp. The bridge
// refuses it with this reason if its settled pose no longer has that stamp at
// the shot's coordinates when the slot would be applied (Q1570).
const staleShotFrame = (e) => e?.status === 412 && e.reason === 'stale-frame';
async function saveShot(n, shot, write, stamp) {
  const address = base;
  markUnsettled(address, write, true);
  const proof = stamp ? `&stamp=${encodeURIComponent(stamp)}` : '';
  const path = `/api/shots/${n}${stamp ? '/frame' : ''}`;
  try {
    const list = await bridgeJson(`${path}?write=${write}${proof}`, {
      method: 'POST',
      body: JSON.stringify(shot),
    });
    markUnsettled(address, write, false);
    return list;
  } catch (e) {
    // An HTTP answer settles the write; a timeout or lost connection doesn't.
    if (e.status) markUnsettled(address, write, false);
    if (stamp && (e.status === 404 || e.status === 405))
      throw new Error(
        'update and restart the bridge to save snapshots with stale-frame protection.',
        { cause: e },
      );
    throw e;
  }
}
// Only a successful observation begun after this refusal may release its
// fence. An open peer nudge still omits its displacement from shared aim.
function confirmShotAim(request, stale) {
  if (
    !stale ||
    request !== bridgeRequest ||
    request.shotAimStale !== stale ||
    hasPeerMove(request.pose)
  )
    return;
  request.shotAimStale = false;
  clearTimeout(request.shotAimRetryTimer);
  delete request.shotAimRetryDelay;
  showPoseLabel();
}
// A 412 invalidates the recall origin even when the saved slot itself is
// unchanged. Retry failed reads and open peer nudges on this connection only,
// one check at a time, with a 1s-to-30s backoff. Polls and Find can check sooner.
async function refreshShotAim(request) {
  if (
    request !== bridgeRequest ||
    !request.ready ||
    !request.shotAimStale ||
    request.checkingShotAim
  )
    return;
  clearTimeout(request.shotAimRetryTimer);
  const check = (request.checkingShotAim = {});
  const current = () =>
    request === bridgeRequest && request.checkingShotAim === check;
  try {
    await refreshSharedAim(request, current);
  } finally {
    if (current()) {
      delete request.checkingShotAim;
      if (request.shotAimStale) {
        const delay = request.shotAimRetryDelay ?? 1000;
        request.shotAimRetryDelay = Math.min(delay * 2, 30000);
        request.shotAimRetryTimer = setTimeout(
          () => refreshShotAim(request),
          delay,
        );
      }
      showPoseLabel();
    }
  }
}
// A slot write the bridge refused because its own list is unreadable or in
// conflict (Q1182): the list this tab loaded no longer describes the bridge.
// Drop readiness and every queued edit made against it, explain the problem
// beside the keys, and reload through the usual load-and-retry path.
const shotListConflict = (e) =>
  e?.status === 409 ||
  (e?.status === 503 &&
    /^(Repair shots\.json|saved shots exist but cannot be read)/.test(
      e.message,
    ));
function invalidateShots(request, e) {
  if (request !== bridgeRequest || !request.shotsReady) return;
  request.shotsReady = false;
  request.shotList = (request.shotList ?? 0) + 1;
  request.slotEdits = [];
  shots = request.savedShots.slice();
  setting = false;
  atSlot = 0;
  const problem =
    typeof e?.message === 'string' && e.message.startsWith('Repair shots.json')
      ? shotsRepair(e.message)
      : 'Saved shots changed on the bridge.';
  setStatus(`Shot not saved: ${problem}`, true);
  $('shotsLoadStatus').textContent = `${problem} Reloading saved shots.`;
  $('shotsLoadStatus').hidden = false;
  clearTimeout(request.shotsRetryTimer);
  renderKeys();
  loadShots(request);
}
async function abandonShotSave(write) {
  const address = base;
  try {
    const { applied } = await bridgeJson('/api/shots/abandon', {
      method: 'POST',
      body: JSON.stringify({ write }),
    });
    if (typeof applied !== 'boolean') return undefined;
    markUnsettled(address, write, false);
    return applied;
  } catch {
    return undefined; // unknown
  }
}
// True once every unsettled write for the current bridge has an answer.
async function settleShotWrites() {
  const address = base;
  for (const id of [...unsettledWrites(address)])
    if (address !== base || (await abandonShotSave(id)) === undefined)
      return false;
  return address === base;
}
// Resolves to { shots } or, when the list is unavailable, { problem }.
async function readShotList(request) {
  let problem = SHOTS_UNAVAILABLE;
  try {
    const list = await ownedRead(
      request.line.signal,
      async (signal) => {
        const r = await cameraFetch(request, '/api/shots', { signal });
        if (r.status === 401)
          throw Object.assign(new Error(r.statusText), { status: 401 });
        if (!r.ok) {
          problem = await shotsReadProblem(r);
          throw new Error('saved shots unavailable');
        }
        return r.json();
      },
      SHOT_READ_TIMEOUT_MS,
    );
    if (!validSavedShots(list)) return { problem: SHOTS_REPAIR };
    return {
      shots: Array.from({ length: MAX_SHOTS }, (_, i) => list[i] ?? null),
    };
  } catch (error) {
    if (error?.status === 401 && request === bridgeRequest) shotsTokenExpired();
    return { problem };
  }
}
async function readShots(request) {
  return (await readShotList(request)).shots ?? null;
}
function setMode(on) {
  if (on && (!bridgeRequest?.ready || !bridgeRequest?.shotsReady)) return;
  setting = on;
  renderKeys();
  if (on) setStatus('SET: press a number to save this view there.');
}
const sameCrop = (a, b) =>
  (!a && !b) || (a && b && a.every((v, i) => Math.abs(v - b[i]) < 0.002));
// The crop a saved shot is recalled with. A width today's zoom range can
// hold is used as saved; an older one outside its limits or between its
// steps takes the range's nearest zoom around the same center, so the
// request, the readout and the range agree. The stored shot is unchanged
// (Q1495).
function shotCrop(s) {
  if (!s.crop) return null;
  const saved = 1 / s.crop[2];
  const zoom = rangeZoom(saved);
  if (Math.abs(1 / zoom - s.crop[2]) < 0.002)
    return { crop: s.crop, zoom, saved };
  if (zoom === 1) return { crop: null, zoom, saved };
  const size = 1 / zoom;
  const origin = (center) => Math.min(1 - size, Math.max(0, center - size / 2));
  const [cx, cy] = cropCenter(s.crop);
  return { crop: [origin(cx), origin(cy), size, size], zoom, saved };
}
// An unmeasured pose is at no shot, whatever its last estimate says (Q1462).
function atShotLocation(s) {
  return (
    !poseLost(poseRequest) &&
    Math.abs(s.pan - pan) < 2 &&
    Math.abs(s.tilt - tilt) < 2 &&
    sameCrop(shotCrop(s)?.crop, crop)
  );
}
// A readback decodes fresh objects, including untouched slots. Compare the
// saved definition exactly, keeping an empty slot distinct from a named center.
function sameShot(a, b) {
  return (
    a === b ||
    (!!a &&
      !!b &&
      a.name === b.name &&
      a.pan === b.pan &&
      a.tilt === b.tilt &&
      JSON.stringify(a.crop ?? null) === JSON.stringify(b.crop ?? null))
  );
}
async function pressSlot(n) {
  if (!connected || !bridgeRequest?.ready || !bridgeRequest?.shotsReady) return;
  if (!setting && bridgeRequest.readingSlot === n) return;
  if (bridgeRequest.picsRefreshing) {
    // The destination may be changing, so stay put, but a press on a running
    // survey's grid still ends that survey and its next stop (Q1213).
    if (surveyController) {
      cancelAim();
      stopSurvey();
      closeGrid();
    }
    return;
  }
  const me = ++aimRun; // a shot press ends a survey or sweep still running
  cancelSweep();
  stopSurvey();
  closeGrid();
  if (setting) {
    setMode(false);
    return askName(n);
  }
  const request = bridgeRequest;
  if (request.shotAimStale) {
    if (request.checkingShotAim) {
      setStatus(
        `Checking camera position. Press shot ${n} again after the check.`,
      );
      return;
    }
    await refreshShotAim(request);
    if (request !== bridgeRequest || me !== aimRun || request.picsRefreshing)
      return;
    if (request.shotAimStale) {
      setStatus(
        `Camera position is unconfirmed. Retry shot ${n} once the bridge has settled.`,
        true,
      );
      return;
    }
  }
  const settleLeft = nudgeRemaining(request);
  if (request.trip || settleLeft > 0) {
    atSlot = 0;
    renderKeys();
    // A cancelled survey can still have a physical trip awaiting its reply
    // or arrival. Only the last recall on this connection may follow it.
    setStatus(`Shot ${n} is waiting for the previous move.`);
    await (request.trip?.finished ?? sleep(Math.ceil(settleLeft)));
    if (
      me !== aimRun ||
      request !== bridgeRequest ||
      request.picsRefreshing ||
      request.readingSlot === n
    )
      return;
  }
  // Recall moves by the difference from the estimate. Like All shots, it
  // waits for Find limits to measure a lost pose (Q1462).
  if (poseLost(request)) {
    atSlot = 0;
    renderKeys();
    setStatus(lostPoseLine(request, `going to shot ${n}`), true);
    return;
  }
  const s = shots[n - 1] ?? CENTER;
  // zoom first, so the snapshot after the move is already framed
  renewSnapshotController(bridgeRequest);
  const framing = shotCrop(s);
  let adjusted = '';
  if (framing) {
    crop = framing.crop;
    $('zoom').value = framing.zoom;
    $('zoomOut').textContent = `${framing.zoom}x`;
    syncZoomPan();
    if (framing.crop !== s.crop) {
      const max = Number($('zoom').max);
      adjusted =
        framing.saved > max
          ? ` It was saved at ${Number(framing.saved.toFixed(2))}x; zoom stops at ${max}x, so it opens at ${framing.zoom}x.`
          : ` It was saved at ${Number(framing.saved.toFixed(2))}x and opens at the nearest zoom step, ${framing.zoom}x.`;
    }
  } else {
    setZoom(1);
  }
  atSlot = atShotLocation(s) ? n : 0;
  renderKeys();
  setStatus(`Shot ${n}: ${s.name}.${adjusted}`);
  if (atSlot) {
    if (!liveOn) snapshot(true, true, { afterArrival: true });
    return;
  }
  const arrived = () => {
    if (
      me === aimRun &&
      request === bridgeRequest &&
      atShotLocation(shots[n - 1] ?? CENTER)
    ) {
      atSlot = n;
      renderKeys();
    }
  };
  // A long trip selects the slot once motion settles, before its frame (Q1328).
  const trip = await aimTo(s.pan, s.tilt, true, me, arrived);
  if (trip?.reached !== false) arrived();
  // Renewing the controller above voided the startup timer's first frame.
  // A recall that needed no move, or whose move was refused, schedules no
  // capture of its own: keep the connection's first-frame obligation (Q1489).
  if (me === aimRun && request === bridgeRequest) scheduleInitialSnapshot();
}
// All nine shots at once: visit every distinct shot (empty slots share the
// center) on the shortest route from here, take a small picture at each, and
// fill a 3 by 3 grid over the picture. With at most nine stops, trying every
// order is quick. Any other move or Esc stops it.
const CENTER = { name: 'center', pan: 0, tilt: 0, crop: null };
function shortestRoute(from, stops) {
  const cost = (a, b) => tripUnits(b.pan - a.pan, b.tilt - a.tilt);
  const idx = stops.map((_, i) => i);
  let best = idx.slice(),
    bestCost = Infinity;
  const used = Array(stops.length).fill(false),
    path = [];
  (function go(at, sum) {
    if (sum >= bestCost) return;
    if (path.length === stops.length) {
      bestCost = sum;
      best = path.slice();
      return;
    }
    for (const i of idx) {
      if (used[i]) continue;
      used[i] = true;
      path.push(i);
      go(stops[i], sum + cost(at, stops[i]));
      path.pop();
      used[i] = false;
    }
  })(from, 0);
  return best.map((i) => stops[i]);
}
// Close Sphere (and any strip view) for All shots. Focus outside the stage
// stays put; focus inside Sphere, which is going away, lands on the ALL key
// either way, whether A or the button asked (Q1355). That is only the return
// target: showGrid() then focuses the grid group itself, and Escape or Close
// brings focus back here (Q1362).
function handStageToGrid() {
  if (!sphereWanted) return;
  const from = document.activeElement;
  const outside = from && from !== document.body && !$('stage').contains(from);
  closeSphere();
  (outside ? from : $('keyAll')).focus();
}
function gridCell(n) {
  return document.querySelector(`#grid [data-cell="${n}"]`);
}
// While the grid covers the picture, the camera image and its controls leave
// keyboard, pointer and accessibility navigation; the grid stays usable (Q1353).
let gridOpener = null;
function coverCameraWithGrid(on) {
  if (on) dropModelDrag(); // an inert model keeps its pointer capture (Q1380)
  for (const el of $('cameraStage').children)
    if (el.id !== 'grid') el.inert = on;
}
function showGrid(keyboard) {
  if (!$('grid').hidden) return;
  gridOpener = document.activeElement;
  $('grid').hidden = false;
  coverCameraWithGrid(true);
  updateCaptionCoverage();
  // The group itself takes focus, so a held Enter cannot press a cell.
  $('grid').focus({ preventScroll: !keyboard });
  if (!keyboard) {
    // A tap can leave ALL at the top of a phone's screen and the grid above
    // it. Reveal the grid before travel, preserving scroll when it fits.
    const grid = $('grid'),
      r = grid.getBoundingClientRect(),
      v = window.visualViewport,
      top = v?.offsetTop ?? 0,
      left = v?.offsetLeft ?? 0,
      height = v?.height ?? window.innerHeight,
      width = v?.width ?? window.innerWidth;
    if (
      r.top < top ||
      r.bottom > top + height ||
      r.left < left ||
      r.right > left + width
    )
      grid.scrollIntoView({
        // Keep Close at the top right reachable even if the grid is larger
        // than the visual viewport (for example, after a pinch zoom).
        block: r.height > height ? 'start' : 'nearest',
        inline: r.width > width ? 'end' : 'nearest',
        behavior: 'instant',
      });
  }
}
function closeGrid() {
  if ($('grid').hidden) return;
  const hadFocus = $('grid').contains(document.activeElement);
  $('grid').hidden = true;
  coverCameraWithGrid(false);
  if (hadFocus) {
    gridOpener?.focus();
    if (!gridOpener?.isConnected || document.activeElement === document.body)
      $('keyAll').focus();
  }
  gridOpener = null;
  updateCaptionCoverage();
  for (const b of document.querySelectorAll('#grid [data-cell]')) {
    const img = b.querySelector('img');
    if (img.src.startsWith('blob:')) URL.revokeObjectURL(img.src);
    img.removeAttribute('src');
    img.hidden = true;
    b.classList.remove('now', 'fresh', 'ir');
  }
  scheduleInitialSnapshot();
}
// One survey owns the camera at a time. Anything that moves the camera or
// switches bridges invalidates it, and its pending reads are aborted (Q757).
let surveyGeneration = 0,
  surveyController = null;
// Every survey announcement fits one live-region write (Q1419, Q1424).
const SURVEY_LINE_MAX = 160;
const surveyDetail = (message) =>
  message?.trim().replace(/\s+/g, ' ') || 'no detail available';
// The same short detail goes in the visible status and its live announcement.
// `max` counts UTF-16 units, the ellipsis included.
function surveyErrorDetail(message, max = 96) {
  const detail = surveyDetail(message);
  if (detail.length <= max) return detail;
  // Leave room for the ellipsis and keep a surrogate pair together.
  const end = Math.max(0, max - 1);
  const cut = end && detail.codePointAt(end - 1) > 0xffff ? end - 1 : end;
  return detail.slice(0, cut) + '…';
}
function shotList(slots, label = 'Shot') {
  return `${label}${slots.length > 1 ? 's' : ''} ${slots.join(', ')}`;
}
function failedShots(slots, reason) {
  return `${shotList(slots)} failed: ${surveyErrorDetail(reason)}.`;
}
// The whole announcement: its slot lists and any suffix come first, and the
// latest reason gets what is left of the line (Q1424). Slots are grouped by
// their full reasons, never by a shortened display copy (Q1425).
function failureSummary(ctl, completed, prefix = '', suffix = '') {
  const slots = [...ctl.failures.keys()].sort((a, b) => a - b);
  const sameReason = slots.filter((n) => ctl.failures.get(n) === ctl.lastWhy);
  const summary = completed
    ? `${slots.length} failed (${shotList(slots, 'shot')})`
    : `${shotList(slots)} failed`;
  const head =
    sameReason.length === slots.length
      ? `${prefix}${summary}: `
      : `${prefix}${summary}. ${shotList(sameReason)} failed: `;
  const tail = `.${suffix}`;
  const room = SURVEY_LINE_MAX - head.length - tail.length;
  return head + surveyErrorDetail(ctl.lastWhy, Math.min(96, room)) + tail;
}
function stopSurvey() {
  const ctl = surveyController;
  if (ctl && statusOwner === ctl.statusOwner) {
    let result = ctl.result;
    if (!result)
      result = ctl.failures.size
        ? failureSummary(ctl, false, 'All shots stopped. ')
        : 'All shots stopped.';
    setStatus(result, false, ctl.statusOwner);
  }
  surveyGeneration++;
  surveyController?.abort();
  if (surveyController?.scanOwner)
    scanReleasesCamera(surveyController.request, surveyController.scanOwner);
  surveyController = null;
}
// Time left in the newest acknowledged nudge on this address, whichever
// Jack-in sent it (Q1422).
function nudgeSettling(request) {
  const settlesAt = Math.max(
    request.settlesAt ?? 0,
    request.pose?.settlesAt ?? 0,
  );
  return Math.min(TRAVEL_MS, settlesAt - performance.now());
}
// Wait up to ms, or until the owning operation is cancelled.
function pauseUntilAbort(ms, signal) {
  if (signal.aborted) return;
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done);
  });
}
// Bound a stalled read independently of the physical trip's ceiling.
const SURVEY_SHOT_MS = 20000;
async function surveyPicture(
  path,
  survey,
  expires = Date.now() + SURVEY_SHOT_MS,
  current = () => true,
  read = (_bmp, blob) => blob,
  confirm,
) {
  const own = new AbortController(),
    stop = () => own.abort();
  survey.addEventListener('abort', stop);
  let timer;
  const gone = new Promise((_, reject) => {
    own.signal.addEventListener('abort', () =>
      reject(new Error(own.timedOut ? 'the camera took too long' : 'stopped')),
    );
    timer = setTimeout(
      () => {
        own.timedOut = true;
        own.abort();
      },
      Math.max(0, expires - Date.now()),
    );
  });
  const check = () => {
    if (Date.now() >= expires) own.timedOut = true;
    if (own.timedOut || own.signal.aborted || !current())
      throw new Error(own.timedOut ? 'the camera took too long' : 'stopped');
  };
  if (survey.aborted) stop();
  try {
    return await Promise.race([
      (async () => {
        check();
        const r = await api(path, { signal: own.signal });
        check();
        if (!r.ok) {
          const body = await r.json().catch(() => null);
          const message =
            typeof body?.error === 'string' ? body.error.trim() : '';
          throw new Error(message || `HTTP ${r.status}`);
        }
        const blob = await r.blob();
        // The infrared state when these bytes arrived labels them; a poll
        // during the decode below cannot relabel them (Q1443).
        const seenIr = ir;
        check();
        if (!blob.size) throw new Error('empty picture');
        // Only a picture the browser can read counts as taken.
        const bmp = await createImageBitmap(blob);
        try {
          check();
          // Decode can outlive a peer's move. Verify this response's stamp
          // afterward, before the caller can paint or file any pixels (Q1561).
          if (confirm) {
            await confirm(r.headers?.get('X-GJ-Snapshot-Pose'));
            check();
          }
          return read(bmp, blob, seenIr);
        } finally {
          bmp.close();
        }
      })(),
      gone,
    ]);
  } finally {
    clearTimeout(timer);
    survey.removeEventListener('abort', stop);
  }
}
const beyondLimits = (pan, tilt) =>
  limits &&
  (pan < limits.panMin ||
    pan > limits.panMax ||
    tilt < limits.tiltMin ||
    tilt > limits.tiltMax);
const excludedShot = 'the shot is beyond the measured limits';
const leftStop = 'the position changed before its picture arrived';
const aimUnavailable =
  "the bridge's shared aim could not be read, so another device's move may be missing";
// Why a lost pose refuses an action that needs it (Q1440, Q1462).
const lostPoseLine = (request, action) =>
  stripUnmeasured(request.pose)
    ? `A Strip scan step ended unmeasured, so the camera may be a step off. Run Find limits before ${action}.`
    : `Position unknown. Run Find limits before ${action}.`;
async function survey(keyboard) {
  if (
    !connected ||
    finding ||
    !bridgeRequest?.ready ||
    !bridgeRequest?.shotsReady ||
    bridgeRequest.picsRefreshing ||
    bridgeRequest.readingSlot
  )
    return;
  if (positionUnknown(bridgeRequest.pose))
    return setStatus(
      'Position unknown. Run Find limits before All shots, so each picture lands on its shot.',
      true,
    );
  // The grid and its close control live in the camera stage, which Sphere
  // makes inert: give the stage back first, so the survey never runs unseen
  // behind it (Q1355). Before claiming the camera: closing ends a sweep.
  handStageToGrid();
  // A model drag held into the survey would release through the grid that
  // covers it and move the camera off the shots (Q1380).
  dropModelDrag();
  const me = ++aimRun;
  stopSurvey();
  const mySurvey = surveyGeneration,
    ctl = (surveyController = new AbortController());
  holdStop();
  ctl.scanOwner = scanTakesCamera();
  ctl.request = bridgeRequest;
  ctl.failures = new Map();
  ctl.statusOwner = Symbol('survey');
  // The first frame this connection still owes now arrives behind this
  // survey's announcements (Q1423).
  if (bridgeRequest.initialSnapshotPending)
    bridgeRequest.initialSnapshotBehindSurvey = true;
  const tell = (text, bad) => setStatus(text, bad, ctl.statusOwner);
  // Each slot keeps its full reason; announcements shorten it (Q1425).
  const recordFailure = (slots, why) => {
    ctl.lastWhy = surveyDetail(why);
    for (const n of slots) ctl.failures.set(n, ctl.lastWhy);
  };
  const request = bridgeRequest,
    scanAt = scanGeneration,
    current = () =>
      me === aimRun &&
      mySurvey === surveyGeneration &&
      connected &&
      request === bridgeRequest &&
      scanAt === scanGeneration;
  closeGrid();
  const targets = shots.map((_, i) => shotPicTarget(i + 1));
  for (let n = 1; n <= 9; n++) {
    const b = gridCell(n);
    b.querySelector('span').textContent =
      `${n} ${shots[n - 1]?.name ?? 'center'}`;
    b.setAttribute(
      'aria-label',
      `Go to shot ${n}: ${shots[n - 1]?.name ?? 'center'}`,
    );
  }
  for (let n = 1; n <= 9; n++) {
    const pic = shotPics[n],
      img = gridCell(n).querySelector('img');
    if (pic?.u) {
      img.src = pic.u;
      img.hidden = false;
    }
  }
  showGrid(keyboard);
  // A trip, or a nudge or Strip scan step whose reply, measurement or
  // settling time is still outstanding, leaves the estimate or the camera in
  // motion. Planning from it, or taking the first picture during it, would
  // file a transit frame as a shot (Q1422, Q1440).
  for (;;) {
    const nudges = [...(request.pose?.nudges ?? [])];
    const settling = nudgeSettling(request);
    if (!request.trip && !nudges.length && settling <= 0) break;
    tell('All shots: waiting for the previous move.');
    if (request.trip) await request.trip.finished;
    else if (nudges.length)
      await Promise.race([
        Promise.all(nudges),
        new Promise((resolve) =>
          ctl.signal.addEventListener('abort', resolve, { once: true }),
        ),
      ]);
    else await pauseUntilAbort(settling, ctl.signal);
    if (!current()) return;
  }
  // An idle connected tab hears of another tab's or device's moves only when
  // it reads the bridge: read it now, before planning from the estimate. A
  // failed read keeps any warning this browser already knows of (Q1479), and
  // no plan is made without it: another device's step may be missing from
  // the estimate (Q1499).
  const endSurvey = (reason) => {
    const done = taken.length
      ? `Only ${taken.length} of 9 shots taken. `
      : 'All shots stopped. ';
    ctl.result = done + reason;
    for (let n = 1; n <= 9; n++) gridCell(n).classList.remove('now');
    tell(ctl.result, true);
    // Pixels painted at stops reached before the survey ended are still saved.
    if (painted) sphereKeep.checkpoint();
    stopSurvey();
  };
  // A failed read and a peer's open nudge are separate refusals: when both
  // hold, the message names both, so neither retry condition is hidden.
  const endUnavailable = () =>
    endSurvey(
      "The bridge's shared aim could not be read, so another device's move may be missing. Try All shots again once the bridge answers." +
        (hasPeerMove(request.pose) ? ` ${peerMoveReason}` : ''),
    );
  const taken = [];
  let painted = false,
    lastReached = null;
  const aimRead = await refreshSharedAim(request, current);
  if (!current()) return;
  if (request.trip) {
    tell('All shots: waiting for the previous move.');
    await request.trip.finished;
  }
  if (!current()) return;
  // A stopped Strip scan step moved the camera by an unmeasured amount: every
  // picture could land beside its shot (Q1440). The same holds once the pose
  // is lost during the run: no further travel starts from it (Q1478).
  const endLost = () =>
    endSurvey(
      stripUnmeasured(request.pose)
        ? 'A Strip scan step ended unmeasured, so the camera may be a step off its shots. Run Find limits before taking the shots.'
        : 'Position unknown. Run Find limits before All shots, so each picture lands on its shot.',
    );
  // A warning this browser already knows of outranks the failed read.
  if (poseLost(request)) return endLost();
  if (!aimRead) return endUnavailable();
  if (hasPeerMove(request.pose)) return endSurvey(peerMoveReason);
  // Distinct stops, each with the slots that share it, classified against
  // the limits as they stand once every earlier move has settled: a nudge
  // reply can shift the measured range (Q1439).
  const stops = [];
  for (let n = 1; n <= 9; n++) {
    const s = shots[n - 1] ?? CENTER;
    // Each stop is framed as its recall would frame it (Q1495).
    const crop = shotCrop(s)?.crop ?? null;
    const key = `${s.pan},${s.tilt},${crop ?? ''}`;
    const have = stops.find((x) => x.key === key);
    if (have) have.slots.push(n);
    else stops.push({ ...s, crop, key, slots: [n] });
  }
  const pending = new Set(stops);
  const reachableStops = () =>
    [...pending].filter((st) => !beyondLimits(st.pan, st.tilt));
  tell(`All shots: ${reachableStops().length} stops on the shortest route.`);
  // What really happened at each stop (taken, above): only a stop the camera
  // reached and answered with a readable picture counts as taken.
  for (let k = 0; k < stops.length; k++) {
    if (!current()) return;
    // A failed probe does not stop the physical move. Resume the route only
    // after that move's guard has settled, using its accepted pose.
    if (request.trip) {
      tell('All shots: waiting for the previous move.');
      await request.trip.finished;
    }
    if (!current()) return;
    // A rejected picture can mean the pose was lost under this run (Q1478).
    if (poseLost(request)) return endLost();
    if (hasPeerMove(request.pose)) return endSurvey(peerMoveReason);
    // Retain unvisited stops: shared limits can expand while a picture is held.
    const route = shortestRoute({ pan, tilt }, reachableStops());
    const st = route[0];
    if (!st) break;
    pending.delete(st);
    for (const n of st.slots) gridCell(n).classList.add('now');
    const dx = Math.round(st.pan - pan),
      dy = Math.round(st.tilt - tilt);
    let expires = Date.now() + SURVEY_SHOT_MS;
    let stopFailed = !!request.trip;
    let why = stopFailed ? 'the camera is still moving' : '';
    if (!stopFailed && (dx || dy)) {
      const { reached, error, conflict } = await travel(
        dx,
        dy,
        me,
        true,
        current,
        ctl.signal,
        expires,
        {
          pan: st.pan,
          tilt: st.tilt,
          extend: (end) => (expires = Math.max(expires, end + SURVEY_SHOT_MS)),
        },
      );
      if (!current()) return;
      if (conflict) {
        const reread = await refreshSharedAim(request, current);
        if (!current()) return;
        if (poseLost(request)) return endLost();
        // Without the read, the refusal cannot be explained or ruled a peer's.
        if (!reread) return endUnavailable();
        return endSurvey(
          hasPeerMove(request.pose)
            ? peerMoveReason
            : 'The shared position changed. Retry All shots.',
        );
      }
      if (!reached && poseLost(request)) return endLost();
      if (!reached) {
        stopFailed = true;
        why =
          error ||
          (Date.now() >= expires
            ? 'the camera took too long'
            : 'the camera did not get there');
      }
    }
    if (!stopFailed) lastReached = st; // the camera is here, picture or not (Q807)
    if (!stopFailed) {
      const capture = shotCapture();
      const { cap } = capture;
      // The picture belongs to this stop only while the estimate is at the
      // stop, unchanged since the picture was asked for, and the current
      // limits still reach it. A travel receipt or shared aim read can move
      // the estimate or the range before or while the read is out: check
      // before asking and again before it is painted, shown or saved (Q1461).
      const issued = {
        pan,
        tilt,
        generation: request.poseGeneration,
        ticket: request.sharedAim?.issued,
      };
      const atStop = () =>
        current() &&
        !request.trip &&
        !poseLost(request) &&
        !hasPeerMove(request.pose) &&
        request.sharedAim?.issued === issued.ticket &&
        pan === issued.pan &&
        tilt === issued.tilt &&
        request.poseGeneration === issued.generation &&
        !Math.round(st.pan - pan) &&
        !Math.round(st.tilt - tilt) &&
        !beyondLimits(st.pan, st.tilt);
      try {
        const q = st.crop
          ? `&crop=${st.crop.map((v) => v.toFixed(4)).join(',')}`
          : '';
        const blob = await surveyPicture(
          `/api/snapshot.jpg?profile=p1${q}`,
          ctl.signal,
          expires,
          atStop,
          (bmp, blob, seenIr) => {
            // Paint the validated bitmap at this stop, before its read releases it.
            if (!st.crop && canPaintFrame(request))
              painted = paintFrame(bmp, cap) || painted;
            // The infrared state seen when this frame arrived labels its grid
            // cell and its stored thumbnail alike; a later poll cannot
            // (Q1426, Q1443).
            capture.ir = seenIr;
            return blob;
          },
          // Read the bridge before the picture is painted or filed: another
          // tab's stopped step, trip or write invalidates it (Q1479). Without
          // that read the picture is not filed (Q1499).
          async (stamp) => {
            if (!(await refreshSharedAim(request, current)))
              throw Object.assign(new Error(aimUnavailable), {
                aimUnavailable: true,
              });
            const proof = await snapshotPoseStatus(
              request,
              stamp,
              st,
              atStop,
              ctl.signal,
            );
            if (proof === 'unavailable')
              throw new Error(
                "the bridge could not verify the picture's position",
              );
            if (proof !== 'matched') throw new Error(leftStop);
          },
        );
        if (!current()) return;
        if (!atStop()) throw new Error(leftStop);
        for (const n of st.slots) {
          const b = gridCell(n),
            img = b.querySelector('img');
          if (img.src.startsWith('blob:')) URL.revokeObjectURL(img.src);
          img.src = URL.createObjectURL(blob);
          img.hidden = false;
          b.classList.add('fresh');
          b.classList.toggle('ir', capture.ir);
        }
        // A validated stop owns these pixels even if the next recall cancels
        // the survey. Its bridge, slot definitions and capture stamp still apply.
        rememberShotPic(
          st.slots.map((n) => targets[n - 1]),
          blob,
          request,
          capture,
        );
      } catch (e) {
        if (!current()) return;
        stopFailed = true;
        why = atStop() ? e.message || 'picture failed' : leftStop;
        // No further stop is planned from an estimate the bridge could not
        // confirm (Q1499). endUnavailable also names an open peer nudge.
        if (e.aimUnavailable) {
          for (const n of st.slots) gridCell(n).classList.remove('now');
          recordFailure(st.slots, why);
          return endUnavailable();
        }
        if (hasPeerMove(request.pose) && !poseLost(request))
          return endSurvey(peerMoveReason);
      }
    }
    if (!current()) return;
    for (const n of st.slots) gridCell(n).classList.remove('now');
    if (stopFailed) {
      recordFailure(st.slots, why);
      tell(`Lost the angle. ${failedShots(st.slots, ctl.lastWhy)}`, true);
    } else {
      taken.push(...st.slots);
      tell(`All shots: ${k + 1} of ${k + route.length}.`);
    }
  }
  // The last stop has no next iteration to notice a pose lost while its
  // picture was out: end it the same way here, before coordinate equality can
  // restore the current-location mark on an unmeasured pose (Q1500).
  if (current() && poseLost(request)) return endLost();
  for (const st of pending)
    if (beyondLimits(st.pan, st.tilt)) recordFailure(st.slots, excludedShot);
  if (current()) {
    atSlot =
      !poseLost(request) &&
      lastReached?.pan === pan &&
      lastReached.tilt === tilt
        ? lastReached.slots[0]
        : 0;
    renderKeys();
    const resultLine = (suffix = '') =>
      ctl.failures.size
        ? failureSummary(
            ctl,
            true,
            `${taken.length ? `Only ${taken.length} of 9 shots taken` : 'No shots taken'}. `,
            suffix,
          )
        : `All shots taken. Press one to go there.${suffix}`;
    ctl.result = resultLine();
    // All slots are accounted for even while this connection saves its pixels.
    const saved = painted ? await sphereKeep.checkpoint() : undefined;
    // Cancellation can publish the count before the final save settles.
    if (
      request === bridgeRequest &&
      statusOwner === ctl.statusOwner &&
      (current() || saved === false)
    )
      tell(
        saved === false
          ? resultLine(' Panorama could not be saved.')
          : ctl.result,
        ctl.failures.size > 0 || saved === false,
      );
    if (!current()) return;
    surveyController = null;
    scanReleasesCamera(request, ctl.scanOwner);
  }
}
$('keyAll').onclick = (e) => survey(e.detail === 0);
for (const b of document.querySelectorAll('#grid [data-cell]'))
  b.onclick = () => pressSlot(+b.dataset.cell);
$('gridClose').onclick = () => {
  cancelAim(); // stop a survey still running
  stopSurvey();
  closeGrid();
  setStatus('Grid closed.');
};

// A small picture of each saved shot, kept in this browser per bridge, so the
// grid and the picture keys always have something to show. Refreshed whenever
// a snapshot is taken at a shot's pan, tilt and zoom, and by ALL.
var shotPics = {};
const picsKey = () => `gm-shotpics:${base}`;
// Only changes that have yet to reach storage overlay the shared map. Keep
// them by bridge so a reconnect can retry them without crossing connections.
const pendingPics = new Map();
function loadShotPics() {
  try {
    mergeShotPics(picsKey(), false);
    // Hydrate deferred clears even when localStorage appears unchanged.
    reconcileShotPics();
  } catch {
    // Picture data is optional on both the initial connect and the shot readback.
    shotPics = {};
    $('shotCacheNotice').hidden = false;
  }
}
// A pending slot contains either its decoded picture or the confirmed edit
// that cleared it. Both use the same ordering when staged and when replayed.
function stageShotPic(n, change) {
  const key = picsKey();
  const previous = pendingPics.get(key)?.[n];
  if (change.u) {
    const edit = readEdit(key, n);
    if (
      (compareShotPics(shotPics[n], change) > 0 &&
        !staleShotPic(edit, shotPics[n], n)) ||
      (!previous?.u && staleShotPic(previous, change, n)) ||
      staleShotPic(edit, change, n)
    )
      return;
    shotPics[n] = change;
  } else if (
    change.target &&
    previous?.u &&
    !staleShotPic(change, previous, n)
  ) {
    // A matching capture may still be waiting for the lock or storage space.
    return;
  } else if (shotPics[n] && staleShotPic(change, shotPics[n], n)) {
    delete shotPics[n];
  }
  if (!pendingPics.has(key)) pendingPics.set(key, {});
  pendingPics.get(key)[n] = change;
}
async function thumbOf(blob, maxSize) {
  const bmp = await createImageBitmap(blob);
  try {
    const scale = maxSize / Math.max(bmp.width, bmp.height);
    const w = Math.max(1, Math.round(bmp.width * scale)),
      h = Math.max(1, Math.round(bmp.height * scale));
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    c.getContext('2d').drawImage(bmp, 0, 0, w, h);
    const url = c.toDataURL('image/jpeg', 0.7);
    if (!/^data:image\/jpeg;base64,.+/.test(url))
      throw new Error('empty thumbnail encoding');
    return url;
  } finally {
    bmp.close();
  }
}
// Slot edits are read, merged and written under a lock shared by every tab
// of this origin: capturing or clearing a slot preserves the other slots,
// and for a slot both tabs captured the newer capture wins.
const PICS_LOCK = 'gm-shotpics';
// Each slot edit (clear, remap, new pose) leaves a small record under its own
// storage key, one key per slot, so two tabs editing different slots cannot
// overwrite each other. A picture whose pose matches the pose a slot had before
// the edit belongs to a view the slot no longer means, so it is never kept
// (Q869). A picture without a pose predates the record: kept only if newer.
const poseKey = (s) =>
  `${s.pan},${s.tilt},${s.crop ? s.crop.map((v) => v.toFixed(4)).join(',') : ''}`;
// After a Find stopped mid-walk the estimate is stale: Snapshot and Download
// still work, but nothing may file the picture under a pose (Q1216).
function poseIsSettled() {
  return (
    aimReady() &&
    !aim &&
    !bridgeRequest.shotAimStale &&
    !poseLost(bridgeRequest)
  );
}
function settledPose() {
  return poseIsSettled() ? poseKey({ pan, tilt, crop }) : null;
}
const editKey = (key, n) => `gm-shotedit:${key}:${n}`;
// Only captures of the same view compete on freshness. Break equal capture
// times consistently across tabs, including older records without pose tags.
function compareShotPics(a, b) {
  if (!a?.u || (a.pose !== undefined && a.pose !== b.pose)) return -1;
  const order = (x, y) => (x > y ? 1 : x < y ? -1 : 0);
  return (
    (a.order && b.order ? a.order - b.order : 0) ||
    (a.cap ?? 0) - (b.cap ?? 0) ||
    (a.order ?? 0) - (b.order ?? 0) ||
    order(a.u, b.u) ||
    order(JSON.stringify(a), JSON.stringify(b))
  );
}
function unreadableShotEdit() {
  $('shotCacheNotice').hidden = false;
  return null;
}
function validatedEdit(edit) {
  // Older edits have only a timestamp and the retired pose.
  if (
    edit &&
    typeof edit === 'object' &&
    !Array.isArray(edit) &&
    Number.isFinite(edit.at) &&
    (edit.pose == null || typeof edit.pose === 'string') &&
    (edit.result === undefined || typeof edit.result === 'string') &&
    (edit.target === undefined || typeof edit.target === 'string') &&
    (edit.since === undefined || Number.isFinite(edit.since)) &&
    (edit.clear === undefined || typeof edit.clear === 'boolean') &&
    (edit.withoutFrame === undefined ||
      typeof edit.withoutFrame === 'boolean') &&
    (!Object.hasOwn(edit, 'shot') || validSavedShots([edit.shot]))
  )
    return edit;
  return unreadableShotEdit();
}
function storedEdit(storage, name) {
  try {
    const raw = window[storage].getItem(name);
    return raw === null ? null : validatedEdit(JSON.parse(raw));
  } catch {
    return unreadableShotEdit();
  }
}
function readEdit(key, n, stored) {
  const name = editKey(key, n);
  let edit = storedEdit('localStorage', name);
  try {
    const picture = stored ? stored[n] : readPictureSlot(key, n);
    if (picture && Object.hasOwn(picture, 'cleared')) {
      const tombstone = validatedEdit(picture.cleared);
      if (tombstone && (!edit || tombstone.at >= edit.at)) edit = tombstone;
    }
  } catch {
    unreadableShotEdit();
  }
  const journal = deferredPictureEdit(key, n);
  const deferred = journal && validatedEdit(journal);
  if (deferred && (!edit || deferred.at > edit.at)) edit = deferred;
  const local = storedEdit('sessionStorage', name);
  return local && (!edit || local.at > edit.at) ? local : edit;
}
function picturePersistenceUnavailable(error) {
  if (error?.name !== 'PictureDatabaseUnavailable' || navigator.locks)
    return false;
  $('pictureNotice').hidden = false;
  return true;
}
async function writeEdit(key, n, edit) {
  const name = editKey(key, n);
  const text = JSON.stringify(edit);
  try {
    localStorage.setItem(name, text);
    return true;
  } catch {
    // Replace the larger picture in one storage write. Peers can see the edit
    // even when the separate edit record cannot fit in the full store.
    try {
      if (!edit.clear) return false;
      const write = (store) => {
        try {
          if (readPictureSlot(key, n)?.u) {
            writePictureSlot(key, n, { cleared: edit });
            return true;
          }
        } catch (error) {
          if (error.name !== 'QuotaExceededError') throw error;
        }
        // The picture may exist only in a peer's memory. Its later retry
        // must see this clear after our tab closes, even with no free bytes.
        return deferPictureEdit(key, n, edit, store);
      };
      try {
        return await serializePictureWrite(key, write);
      } catch (error) {
        if (error.name !== 'PictureDatabaseUnavailable' || !navigator.locks)
          throw error;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2000);
      try {
        return await navigator.locks.request(
          PICS_LOCK,
          { signal: controller.signal },
          () => serializePictureWrite(key, write, true),
        );
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      picturePersistenceUnavailable(error);
      return false;
    }
  }
}
// Poses from this tab's own SET keep its exact numbers; a list read back from
// the bridge is rounded (whole steps, crops to 0.001). Both name one view.
function samePose(a, b) {
  if (a === b) return true;
  const x = String(a).split(','),
    y = String(b).split(',');
  return (
    x.length === y.length &&
    x.every(
      (v, i) =>
        v === y[i] ||
        (v !== '' &&
          y[i] !== '' &&
          Math.abs(Number(v) - Number(y[i])) < (i < 2 ? 0.5 : 0.002)),
    )
  );
}
// The pose this tab last confirmed with the bridge for slot n, or null while
// the list is unknown or this tab still has an edit for that slot in flight.
function confirmedPose(n) {
  const request = bridgeRequest;
  const i = n - 1;
  if (
    !request?.shotsReady ||
    request.pendingShots?.[i] ||
    request.slotEdits[i]?.pending
  )
    return null;
  return poseKey(request.savedShots[i] ?? CENTER);
}
// A confirmed clear also retires older captures regardless of pose. The
// record survives an interrupted lock wait and is reapplied on the next load.
function staleShotPic(edit, entry, n) {
  if (!edit || !Object.hasOwn(edit, 'shot')) {
    // No page recorded the slot's latest assignment (another device, or a
    // tab that closed before the bridge answered): the list the bridge last
    // served decides which view the slot means (Q1124).
    const confirmed = confirmedPose(n);
    if (
      confirmed &&
      entry.pose !== undefined &&
      !samePose(entry.pose, confirmed)
    )
      return true;
    if (!edit) return false;
  }
  // A delayed record from an older page can describe a superseded edit.
  // Keep a picture that matches the destination we verified on the bridge.
  const request = bridgeRequest;
  const i = n - 1;
  if (
    Object.hasOwn(edit, 'shot') &&
    request?.shotsReady &&
    request.knownShotEdits[i] === JSON.stringify(edit) &&
    JSON.stringify(edit.shot) !== JSON.stringify(request.savedShots[i])
  )
    return entry.pose !== poseKey(request.savedShots[i] ?? CENTER);
  // Every confirmed assignment, including a first save or a rename at the
  // same pose, records the view the slot now means. A capture of any other
  // view came from a tab that has not seen the change yet (Q1122).
  if (
    Object.hasOwn(edit, 'shot') &&
    entry.pose !== undefined &&
    !samePose(entry.pose, edit.result ?? poseKey(edit.shot ?? CENTER))
  )
    return true;
  if (entry.pose === undefined) return !(entry.cap > edit.at);
  if (entry.pose === edit.pose) return true;
  if (edit.clear) return !(entry.cap > edit.at);
  // A frame-less SET can receive its first matching picture between submit
  // and acknowledgment, including a picture already stored by another tab.
  if (edit.target) {
    if (entry.pose !== edit.target) return true;
    if (entry.cap > edit.since) return false;
  }
  // A position saved before its first frame can still use that frame when
  // it finishes decoding. Only pictures already made are retired (Q786).
  return edit.withoutFrame && !(entry.at > edit.at);
}
function readPicCache(key) {
  let stored = {},
    legacy,
    readable = true;
  try {
    legacy = legacyPictures(key);
    for (let n = 1; n <= MAX_SHOTS; n++) {
      const entry = readPictureSlot(key, n, legacy);
      if (entry) stored[n] = entry;
    }
  } catch {
    readable = false;
    stored = { ...shotPics };
  }
  const records = Array.from({ length: MAX_SHOTS }, (_, i) =>
    readEdit(key, i + 1, stored),
  );
  return { readable, stored, records, legacy };
}
// Edit records notify peers that a slot changed. Only the bridge can say
// which POST won, since HTTP acknowledgments can arrive in any order.
function checkPeerShotEdits(records) {
  const edits = new Map();
  const request = bridgeRequest;
  if (!request?.shotsReady) return edits;
  for (let i = 0; i < MAX_SHOTS; i++) {
    if (request.pendingShots?.[i]) continue;
    const record = records[i];
    if (!record || !Object.hasOwn(record, 'shot')) continue;
    const marker = JSON.stringify(record);
    if (marker !== request.knownShotEdits[i]) edits.set(i, marker);
  }
  // ALL planned its route from the old destinations. Stop it before a GET
  // or picture-lock wait lets the route advance to a retired stop (Q1298).
  if (edits.size && !$('grid').hidden) {
    cancelAim();
    stopSurvey();
    closeGrid();
  }
  return edits;
}
function mergeShotPics(key, persist, verified) {
  const { readable, stored, records, legacy } = readPicCache(key);
  const before = { ...stored };
  const request = bridgeRequest;
  const edits = checkPeerShotEdits(records);
  if ([...edits].some(([i, marker]) => verified?.edits?.get(i) !== marker)) {
    request.picsRefreshing = true;
    renderKeys();
    return null; // Fetch these destinations outside the picture lock.
  }
  if (verified && request.shotsReady) {
    // A local write or its rollback can settle during the GET or lock wait.
    // Read again before replacing a slot that became eligible in the interim.
    if (
      verified.list !== request.shotList ||
      verified.before.some(
        ({ shot, edit, pending }, i) =>
          !request.pendingShots?.[i] &&
          (pending ||
            shot !== request.savedShots[i] ||
            edit !== request.slotEdits[i]),
      )
    ) {
      request.rereadShots = true;
      return null;
    }
    // Other devices leave no browser marker. The GET covers their slots too.
    for (let i = 0; i < MAX_SHOTS; i++) {
      if (request.pendingShots?.[i]) continue;
      shots[i] = request.savedShots[i] = verified.shots[i];
      if (
        atSlot === i + 1 &&
        (!poseIsSettled() || !atShotLocation(shots[i] ?? CENTER))
      )
        atSlot = 0;
    }
    for (const [i, marker] of edits) request.knownShotEdits[i] = marker;
    request.rereadShots = false;
    announceVerifiedShotCancels(request);
    dropChangedShotWaits(request, edits);
  }
  const pending = pendingPics.get(key);
  for (let n = 1; n <= 9; n++) {
    const change = pending?.[n];
    if (!stored[n] && !change) continue;
    const shared = records[n - 1];
    const edit =
      change && !change.u && !(shared?.at > change.at) ? change : shared;
    if (stored[n]?.u && staleShotPic(edit, stored[n], n)) delete stored[n];
    if (!change?.u) continue;
    if (
      compareShotPics(stored[n], change) > 0 ||
      staleShotPic(edit, change, n)
    ) {
      delete pending[n]; // a newer capture or slot edit superseded this picture
    } else stored[n] = change;
  }
  shotPics = stored;
  // Quota can delay storing a picture, but the reconciled keys are usable.
  if (readable && request) {
    request.picsRefreshing = false;
    if (request.shotsReady) $('shotsLoadStatus').hidden = true;
  }
  renderKeys(!!verified);
  if (!readable) return false;
  let saved = true;
  for (let n = 1; n <= MAX_SHOTS; n++) {
    // An explicit frame-less edit shadows any legacy image for this slot.
    const clear = pending?.[n] && !pending[n].u && !stored[n];
    if (
      clear ||
      (stored[n] !== before[n] &&
        JSON.stringify(stored[n]) !== JSON.stringify(before[n]))
    ) {
      if (!persist) return false;
      try {
        writePictureSlot(key, n, stored[n] ?? null, legacy);
      } catch {
        saved = false;
        continue; // Another slot's clear may still fit and free space.
      }
    }
    if (pending) delete pending[n];
  }
  if (saved) pendingPics.delete(key);
  return saved;
}
// Re-read before applying dirty slots. The exclusive transaction also covers
// pages without Web Locks and clear records published under quota pressure.
async function reconcileShotPics() {
  const request = bridgeRequest;
  if (!request) return;
  const key = picsKey();
  // A storage event can arrive while another flush is waiting on its lock.
  const edits =
    request.picsRefreshing && (!request.picsFlushing || !$('grid').hidden)
      ? checkPeerShotEdits(readPicCache(key).records)
      : null;
  // After a failed verification GET, leave the advertised timer in charge.
  // Snapshots can still stage thumbnails for the flush at that deadline.
  if (request.picsFlushing || request.waitingToReadShots) return;
  request.picsFlushing = true;
  clearTimeout(request.picsRetryTimer);
  let deadline, verified;
  function finish(saved, sessionOnly = false) {
    clearTimeout(deadline);
    request.picsFlushing = false;
    if (request !== bridgeRequest) return;
    if (saved === null) {
      reconcileShotPics();
      return;
    }
    if (saved || sessionOnly) {
      request.picsRetryDelay = 1000;
      return;
    }
    const delay = request.picsRetryDelay ?? 1000;
    request.picsRetryTimer = setTimeout(() => {
      request.waitingToReadShots = false;
      if (request === bridgeRequest) reconcileShotPics();
    }, delay);
    request.picsRetryDelay = Math.min(delay * 2, 30000);
  }
  // Release the in-flight flag in the same turn as the merge. Every change
  // staged while waiting is in the map, and the next change can start a flush.
  const merge = () =>
    finish(request === bridgeRequest && mergeShotPics(key, true, verified));
  try {
    if (request.shotsReady && (request.rereadShots || edits?.size)) {
      const list = request.shotList;
      const before = request.savedShots.map((shot, i) => ({
        shot,
        edit: request.slotEdits[i],
        pending: !!request.pendingShots?.[i],
      }));
      const { shots, problem } = await readShotList(request);
      if (request !== bridgeRequest) return finish(false);
      if (!shots) {
        request.waitingToReadShots = true;
        showShotsRetry(problem, request.picsRetryDelay ?? 1000);
        return finish(false);
      }
      verified = { edits, shots, before, list };
    }
    if (navigator.locks) {
      const controller = new AbortController();
      deadline = setTimeout(() => controller.abort(), 2000);
      await navigator.locks.request(
        PICS_LOCK,
        { signal: controller.signal },
        () => serializePictureWrite(key, merge, true),
      );
    } else await serializePictureWrite(key, merge);
  } catch (error) {
    if (picturePersistenceUnavailable(error)) {
      // Recheck edit markers and apply the bridge response in memory. A new
      // marker still needs a fresh GET, even though pictures cannot be saved.
      finish(
        request === bridgeRequest && mergeShotPics(key, false, verified),
        true,
      );
    } else finish(false);
  }
}
addEventListener('storage', (e) => {
  const key = picsKey();
  if (
    e.key === key ||
    e.key?.startsWith(`${key}:slot:`) ||
    e.key?.startsWith(`gm-shotedit:${key}:`)
  ) {
    if (bridgeRequest) bridgeRequest.picsRefreshing = true;
    renderKeys();
    reconcileShotPics();
  }
});
// Bind the pose and any unconfirmed SET when a snapshot matches a slot or
// a survey plans its visit. Either can change while the picture is in flight.
function shotPicTarget(n) {
  const edit = bridgeRequest.slotEdits[n - 1];
  return {
    n,
    pose: poseKey(shots[n - 1] ?? CENTER),
    edit: edit?.pending ? edit : null,
  };
}
async function rememberShotPic(
  targets,
  blob,
  request,
  capture,
  current = () => true,
  verifyPose,
) {
  try {
    if (request.trip) return;
    const { cap, takenAt } = capture;
    const [u, order] = await Promise.all([thumbOf(blob, 320), capture.order]);
    if (verifyPose && !(await verifyPose())) return;
    if (request !== bridgeRequest || !current()) return;
    // Captures label their own infrared state when validated (Q1426).
    const pic = {
      u,
      at: captureStamp(),
      cap,
      takenAt,
      order,
      ir: capture.ir ?? ir,
    };
    for (const { n, pose, edit } of targets) {
      if (
        (edit && request.slotEdits[n - 1] !== edit) ||
        pose !== poseKey(shots[n - 1] ?? CENTER)
      )
        continue;
      const entry = { ...pic, pose };
      if (edit?.pending) {
        if (!edit.candidate || cap > edit.candidate.cap) edit.candidate = entry;
      } else stageShotPic(n, entry);
    }
    renderKeys();
    reconcileShotPics();
  } catch {
    /* not a picture the browser can read */
  }
}
// After a snapshot: if the camera is at one or more shots, refresh them.
function rememberPose(blob, request, capture, current, verifyPose) {
  const slots = [];
  for (let n = 1; n <= 9; n++) {
    const s = shots[n - 1] ?? CENTER;
    if (atShotLocation(s)) slots.push(shotPicTarget(n));
  }
  if (slots.length)
    rememberShotPic(slots, blob, request, capture, current, verifyPose);
}
// What the shot keys show: numbers (compact), names, or pictures.
var keyLabel = store.get('gm-keylabel', 'numbers');
for (const r of document.querySelectorAll('input[name="keylabel"]')) {
  r.checked = r.value === keyLabel;
  r.onchange = () => {
    keyLabel = r.value;
    store.set('gm-keylabel', keyLabel);
    renderKeys();
  };
}
// Night vision tint.
const TINTS = { red: '#ff2a2a', green: '#36ff6b', blue: '#2a8cff' };
function applyTint() {
  const t = store.get('gm-tint', 'red'),
    c = t === 'custom' ? store.get('gm-tint-color', '#ff2bd6') : TINTS[t];
  document.documentElement.style.setProperty('--tint', c || 'transparent');
}
for (const r of document.querySelectorAll('input[name="tint"]')) {
  r.checked = r.value === store.get('gm-tint', 'red');
  r.onchange = () => {
    store.set('gm-tint', r.value);
    applyTint();
  };
}
$('tintColor').value = store.get('gm-tint-color', '#ff2bd6');
$('tintColor').oninput = () => {
  store.set('gm-tint-color', $('tintColor').value);
  store.set('gm-tint', 'custom');
  document.querySelector('input[name="tint"][value="custom"]').checked = true;
  applyTint();
};
applyTint();
// The strip and the naming form are exactly as wide as the picture.
new ResizeObserver(() => {
  const w = `${$('stage').offsetWidth}px`;
  $('keys').style.width = w;
  $('shotForm').style.width = w;
}).observe($('stage'));

// Questions from agents (POST /api/ask): the open one shows over the picture
// with a key per choice and, when allowed, a box for another answer.
var askShown = null;
let askPoll = 0,
  latestAsk = 0;
async function pollAsk() {
  if (!connected || document.hidden) return;
  try {
    const request = bridgeRequest;
    const poll = ++askPoll;
    const r = await api('/api/ask/pending', {
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) return;
    const a = await r.json();
    if (request !== bridgeRequest || poll < latestAsk) return;
    latestAsk = poll;
    if (!a.id) {
      if (askShown) hideAsk(false);
      return;
    }
    if (askShown?.id === a.id && askShown.owner === request) return;
    showAsk(a, request, base, token);
  } catch {
    /* next time */
  }
}
function hideAsk(invalidate = true) {
  if (invalidate) latestAsk = ++askPoll;
  askShown?.controller.abort();
  askShown = null;
  $('askBar').hidden = true;
  $('askChoices').replaceChildren();
  $('askBar').onsubmit = (e) => e.preventDefault();
}
function showAsk(a, owner, address, credential) {
  askShown?.controller.abort();
  const question = {
    id: a.id,
    owner,
    address,
    credential,
    controller: new AbortController(),
  };
  askShown = question;
  $('askQ').textContent = a.question;
  const box = $('askChoices');
  box.replaceChildren();
  (a.choices || []).forEach((c, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    const letter = 'ABCD'[i];
    b.textContent = `${letter}: ${c}`;
    b.onclick = () => answerAsk(question, letter.toLowerCase());
    box.append(b);
  });
  if (a.other) {
    const t = document.createElement('input');
    t.type = 'text';
    t.maxLength = 120;
    t.placeholder = 'Something else';
    t.setAttribute('aria-label', 'Another answer');
    const b = document.createElement('button');
    b.type = 'submit';
    b.textContent = 'Send';
    box.append(t, b);
    $('askBar').onsubmit = (e) => {
      e.preventDefault();
      if (t.value.trim()) answerAsk(question, 'other', t.value.trim());
    };
  } else $('askBar').onsubmit = (e) => e.preventDefault();
  $('askBar').hidden = false;
  setStatus(`A question for you: ${a.question}`);
}
async function answerAsk(question, choice, text) {
  if (question !== askShown || question.owner !== bridgeRequest) return;
  let status = null;
  try {
    const result = await ownedRead(
      question.controller.signal,
      async (signal) => {
        const r = await bridgeFetch(
          question.address,
          question.credential,
          `/api/ask/${question.id}/answer`,
          {
            method: 'POST',
            body: JSON.stringify(text ? { choice, text } : { choice }),
            signal,
          },
        );
        status = r.status;
        if (r.ok) return { message: 'Answer sent.' };
        const body = await r.json().catch(() => null);
        if (r.status === 409) {
          const messages = {
            answered: 'Already answered (by voice or another screen).',
            timeout: 'Question timed out without an answer.',
            failed: 'Question failed before an answer was recorded.',
          };
          return {
            message: messages[body?.status] || 'This question is closed.',
          };
        }
        const detail = body?.error || r.statusText;
        throw new Error(`HTTP ${r.status}${detail ? ' — ' + detail : ''}`);
      },
      5000,
    );
    if (question !== askShown || question.owner !== bridgeRequest) return;
    setStatus(result.message);
    hideAsk();
  } catch (e) {
    if (question !== askShown || question.owner !== bridgeRequest) return;
    setStatus(
      `Answer not sent: ${e instanceof BridgeTimeout && status ? `HTTP ${status}` : e.message}`,
      true,
    );
  }
}
setInterval(pollAsk, 2000);

// Name the shot in a small form that takes the strip's place (no pop-up).
// The form is bound to the definition it shows, not just the slot number: a
// Save or Clear must not replace a shot another tab saved there that this
// person has never seen (Q1314).
var naming = 0;
var namingSeen = null;
var namingHeld = false;
function askName(n) {
  naming = n;
  namingSeen = shots[n - 1] ?? null;
  namingHeld = false;
  $('shotLabel').textContent = `Shot ${n} name`;
  $('shotName').value = namingSeen?.name ?? `Shot ${n}`;
  $('shotForm').hidden = false;
  $('keys').hidden = true;
  renderNaming();
  $('shotName').focus();
  $('shotName').select();
  setStatus(`Name shot ${n}, then Save (Enter). Esc cancels.`);
}
function closeName() {
  naming = 0;
  namingSeen = null;
  namingHeld = false;
  $('shotForm').hidden = true;
  $('keys').hidden = false;
}
// Another tab published an edit to slot n that this page has not yet checked
// against the bridge's list. Until the check lands, the slot's definition is
// unknown here.
function peerEditUnverified(n) {
  const request = bridgeRequest;
  if (!request?.knownShotEdits) return false;
  let record;
  try {
    record = readEdit(picsKey(), n);
  } catch {
    return false;
  }
  return (
    !!record &&
    Object.hasOwn(record, 'shot') &&
    JSON.stringify(record) !== request.knownShotEdits[n - 1]
  );
}
// Hold Save and Clear while the open slot has an unverified peer edit, and
// show a verified replacement before either can act on it.
function renderNaming(verified = false) {
  const n = naming;
  if (!n) return;
  const held = peerEditUnverified(n);
  const current = shots[n - 1] ?? null;
  if (!held && !sameShot(current, namingSeen)) {
    // Only a verified peer read can replace the form's name or announce a
    // peer change. Our own optimistic writes and rollbacks also change shots
    // (Q1601); follow those silently so a failed save keeps its name and error.
    if (verified && !bridgeRequest?.pendingShots?.[n - 1]) {
      const name = $('shotName');
      if (name.value.trim() === (namingSeen?.name ?? `Shot ${n}`))
        name.value = current?.name ?? `Shot ${n}`;
      setStatus(
        current
          ? `Shot ${n} was changed in another window: now ${current.name}. Save or Clear again to replace it.`
          : `Shot ${n} was cleared in another window. Save again to use it.`,
      );
    }
    namingSeen = current;
  } else if (held && !namingHeld)
    setStatus(
      `Shot ${n} was changed in another window. Checking the bridge before Save or Clear.`,
    );
  namingHeld = held;
  // aria-disabled, not the native attribute: a disabled button drops keyboard
  // focus to the page body, where Esc no longer reaches the form (Q1602). The
  // submit and Clear handlers already refuse while held (namingCurrent).
  for (const id of ['shotSubmit', 'shotClear'])
    if (held) $(id).setAttribute('aria-disabled', 'true');
    else $(id).removeAttribute('aria-disabled');
  // Hiding a focused Clear (a peer cleared the slot) would drop focus too.
  if (!namingSeen && document.activeElement === $('shotClear'))
    $('shotName').focus();
  $('shotClear').hidden = !namingSeen;
}
// True when the open form still describes the slot as the bridge has it.
function namingCurrent(n) {
  renderNaming();
  return !namingHeld && sameShot(shots[n - 1] ?? null, namingSeen);
}
// True when a waiting SET's slot changed under it (Q1571): `edits` holds the
// peer edit markers a bridge check just confirmed, a confirmed definition
// differs from the one the user saw, or another tab published an edit this
// tab has not checked yet. This tab's own writes change neither.
function shotWaitChanged(request, n, wait, edits) {
  const i = n - 1;
  return (
    !!edits?.has(i) ||
    (wait.seen !== undefined &&
      !request.pendingShots?.[i] &&
      !sameShot(shots[i] ?? null, wait.seen)) ||
    peerEditUnverified(n)
  );
}
// Name what the slot holds when the line is written, not what it held when
// the wait began (Q1587). Until this tab checks a peer's edit against the
// bridge, its copy of the slot still holds the replaced definition, so the
// line says the check is running and the verified merge names the result.
function cancelShotWait(request, n) {
  if (peerEditUnverified(n)) {
    setStatus(
      `Shot ${n} not saved. It was changed in another window. Checking the bridge for its new contents.`,
      true,
    );
    (request.shotCancelNews ??= new Map()).set(n - 1, statusWrites);
    return;
  }
  request.shotCancelNews?.delete(n - 1);
  announceShotCancel(n, true);
}
function announceShotCancel(n, bad) {
  const current = shots[n - 1];
  setStatus(
    current
      ? `Shot ${n} not saved. It was changed in another window: now ${current.name}. Save again to replace it.`
      : `Shot ${n} not saved. It was cleared in another window. Save again to use it.`,
    bad,
  );
}
// After a verified merge, finish each "Checking the bridge" line whose slot
// is now confirmed, unless a newer line has replaced it.
function announceVerifiedShotCancels(request) {
  const news = request.shotCancelNews;
  if (!news) return;
  for (const [i, writes] of news) {
    if (peerEditUnverified(i + 1)) continue;
    news.delete(i);
    if (writes === statusWrites) announceShotCancel(i + 1, false);
  }
}
// Cancel waiting SETs whose slot a reconciled edit replaced.
function dropChangedShotWaits(request, edits) {
  const waits = request.shotWaits;
  if (!waits) return;
  for (let i = 0; i < MAX_SHOTS; i++) {
    const wait = waits[i];
    if (!wait || !shotWaitChanged(request, i + 1, wait, edits)) continue;
    delete waits[i];
    cancelShotWait(request, i + 1);
  }
}
const shotProofUnavailable = (n, retryable) =>
  `Shot ${n} not saved. The bridge could not verify this view's position. ${retryable ? 'Try SET again.' : 'Take a fresh Snapshot and try SET again.'}`;
// `still` is the camera still SET named when it was submitted; a resumed
// submission passes it back so a later still can never stand in (Q1569).
function storeShot(n, shot, still) {
  const request = bridgeRequest;
  if (!request?.shotsReady || !request.ready) return;
  const index = n - 1;
  // Any newer edit of this slot replaces one still waiting below.
  const waits = (request.shotWaits ??= []);
  delete waits[index];
  const resumed = !!still;
  still ??=
    shot && displayedCamera && !$('snap').hidden
      ? { camera: displayedCamera, blob: displayedShot }
      : null;
  // The still on stage can appear before its pose is filed (Q1563). SET
  // waits once for that still's own bounded lookup instead of refusing it or
  // trusting an older frame (Q1562), then decides with that still's proof.
  const filing =
    still &&
    !resumed &&
    !cameraPoseFrames.has(still.camera) &&
    cameraPoseFilings.get(still.camera);
  if (filing) {
    // Like the form, the wait is bound to the slot the user saw: a peer edit
    // this tab reconciles meanwhile cancels it instead of being overwritten
    // (Q1571).
    // An earlier edit of this slot from this tab may still be writing; its
    // optimistic value is not a confirmed definition, so only a peer's edit
    // marker can cancel the wait then.
    const wait = {
      list: request.shotList,
      seen: request.pendingShots?.[index] ? undefined : (shots[index] ?? null),
    };
    waits[index] = wait;
    setStatus(`Shot ${n} is waiting for this view's position check.`);
    const resume = (status) => {
      if (
        request !== bridgeRequest ||
        waits[index] !== wait ||
        request.shotList !== wait.list
      )
        return;
      delete waits[index];
      // A peer edit of the slot outranks the proof result: say what the slot
      // holds now (Q1571). Otherwise only a matched proof may save (Q1581).
      if (shotWaitChanged(request, n, wait)) {
        cancelShotWait(request, n);
        return;
      }
      if (status !== 'matched') {
        setStatus(
          status === 'changed'
            ? `Shot ${n} not saved. That view moved before its position check finished. Take a fresh Snapshot with a verified position before saving it.`
            : shotProofUnavailable(n, cameraPoseFrames.has(still.camera)),
          true,
        );
        return;
      }
      storeShot(n, shot, still);
    };
    filing.then(resume, resume);
    return;
  }
  const candidate = still
    ? cameraPoseFrames.get(still.camera)
    : request.poseFrame;
  const frame = shot && candidate?.pose === poseKey(shot) ? candidate : null;
  // SET names the camera still that was on stage when it was submitted. A
  // verified frame of a different still, or a still whose pose could not be
  // verified, cannot stand in for it. Before any camera still is shown,
  // coordinate-only presets remain usable.
  if (still && (!frame || frame.blob !== still.blob)) {
    setStatus(
      `Shot ${n} not saved. Take a fresh Snapshot with a verified position before saving this view.`,
      true,
    );
    return;
  }
  const list = request.shotList;
  const edit = { pending: !!shot, candidate: null };
  request.slotEdits[index] = edit;
  const current = () =>
    request === bridgeRequest && request.slotEdits[index] === edit;
  // Retire this capture's proof everywhere SET or a thumbnail could reuse it.
  const retireFrame = () => {
    if (request.poseFrame === frame) delete request.poseFrame;
    for (const camera of [still?.camera, displayedCamera])
      if (camera && cameraPoseFrames.get(camera) === frame)
        cameraPoseFrames.delete(camera);
  };
  const checkFrame = async () => {
    const status = await snapshotPoseStatus(
      request,
      frame.stamp,
      shot,
      // The submitted crop is already bound to this frame. A later digital
      // zoom does not change the physical pose its bridge stamp proves (Q890).
      () => current() && !request.trip && poseIsSettled(),
      request.line.signal,
    );
    // A newer edit of this slot only supersedes this check. It says nothing
    // about the capture, so only a check this edit still owns retires the
    // shared proof (Q1573).
    if (status === 'changed' && current()) retireFrame();
    return status;
  };
  // Compare readback with what the bridge stores, including its name cleanup
  // and coordinate rounding, so normalization alone is not supersession.
  const storedDefinition = (value) =>
    value && {
      name: cleanShotName(value.name),
      pan: Math.round(value.pan),
      tilt: Math.round(value.tilt),
      crop: value.crop?.map((v) => Math.round(v * 1000) / 1000) ?? null,
    };
  const definition = storedDefinition(shot);
  // Bind the submitted position to its camera capture before queuing the POST.
  // Its original stamp lets a newer matching frame win during the write (Q792).
  // Without a frame, keep the submit time for the conditional cleanup.
  const cap = frame?.cap ?? captureStamp();
  // ALL planned its route from the old slots, including empty slots at center.
  if (poseKey(shots[index] ?? CENTER) !== poseKey(shot ?? CENTER)) {
    stopSurvey();
    closeGrid();
  }
  shots[index] = shot;
  // Count queued edits per slot, so a reload from the bridge leaves the
  // slots still waiting to be written showing their edits.
  const pending = (request.pendingShots ??= Array(MAX_SHOTS).fill(0));
  pending[index]++;
  renderKeys();

  // Send only this slot: another browser may have edited the shared list since
  // we loaded it. Keep this connection's writes ordered for rollback and status.
  async function write() {
    // An edit queued behind a list conflict belongs to the dropped list.
    if (!current() || request.shotList !== list) return;
    // A write this tab never settled must be fenced before this one (Q1194).
    let settleDelay = 1000;
    while (!(await settleShotWrites())) {
      if (request !== bridgeRequest) return;
      if (current())
        setStatus(
          `Shot ${n} is waiting for the bridge to settle an earlier save.`,
        );
      await sleep(settleDelay);
      settleDelay = Math.min(settleDelay * 2, 30000);
    }
    if (!current() || request.shotList !== list) return;
    const before = request.savedShots[index];
    const previousRecord = JSON.stringify(readEdit(picsKey(), n));
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    try {
      // Queueing a SET is not proof at commit: a peer may have moved since
      // this exact frame was shown, even if it returned to the same coordinates.
      if (frame) {
        const proof = await checkFrame();
        if (!current() || request.shotList !== list) return;
        // A pending write keeps its optimistic label and leaves this slot's
        // peer marker unverified until the write settles. Check it before
        // sending the POST, even when the camera proof still matches.
        if (peerEditUnverified(n)) {
          shots[index] = request.savedShots[index];
          renderKeys();
          cancelShotWait(request, n);
          return;
        }
        if (proof === 'unavailable') {
          shots[index] = request.savedShots[index];
          setStatus(shotProofUnavailable(n, true), true);
          renderKeys();
          return;
        }
        if (proof === 'changed')
          throw new Error(
            'the view changed; take a fresh Snapshot before saving this view',
          );
      }
      // The bridge rechecks the stamp as it applies the slot, since a peer
      // can move between that check and this POST (Q1570).
      const applied = await saveShot(n, shot, id, frame?.stamp);
      if (request !== bridgeRequest) return;
      // Another tab published this slot while our response was in flight.
      // Preserve its thumbnail and clear record if the bridge moved on.
      const peerRecord = JSON.stringify(readEdit(picsKey(), n));
      if (previousRecord !== peerRecord) {
        const fresh = await readShots(request);
        if (request !== bridgeRequest) return;
        if (
          !fresh ||
          peerRecord !== JSON.stringify(readEdit(picsKey(), n)) ||
          JSON.stringify(fresh[index]) !==
            JSON.stringify(applied[index] ?? null)
        ) {
          if (current()) setStatus(`Refreshing shot ${n} from the bridge.`);
          return;
        }
      }
    } catch (e) {
      if (request !== bridgeRequest) return;
      if (e instanceof BridgeTimeout) {
        // The bridge may have saved it and only the answer was lost (Q875).
        if (await settleTimeout(id, e, before)) return finish(before);
        return;
      }
      if (shotListConflict(e) && request.shotList === list)
        return invalidateShots(request, e);
      if (staleShotFrame(e)) {
        // A 412 proves this capture is stale, so retire its proof and fence
        // recall until the shared aim is read again (Q1577).
        retireFrame();
        atSlot = 0;
        // Q1584: stop unsent steps before anything else can send them, and
        // say so when there was movement to stop. Q1585: each refusal gets a
        // fresh fence identity and restarts the bounded retry backoff.
        // Q1589: a held key or pad repeats on its own timer, which never
        // checks aimRun, so it has to be released here too. Clearing heldKey
        // makes the still-held key wait for a fresh press. Q1590: a Sweep's
        // stalled picture read never checks aimRun either, so it is closed
        // here, and a survey stops even when its list was replaced.
        const stopped =
          aim ||
          request.trip ||
          heldKey ||
          holdTimer ||
          sweeping ||
          finding ||
          stripping ||
          surveyController;
        holdStop();
        heldKey = null;
        cancelAim(request);
        cancelSweep();
        // Find and Strip scan each own an abort controller. Find can also
        // have a follow-up Sweep scheduled after releasing the camera.
        scanGeneration++;
        cancelFind();
        stripController?.abort();
        request.shotAimStale = {};
        delete request.shotAimRetryDelay;
        const stoppedStatus =
          'Shot not saved: the view changed. Remaining movement stopped; any move already sent will finish. Take a fresh Snapshot after the position check.';
        if (stopped) setStatus(stoppedStatus, true);
        const aimCheck = refreshShotAim(request);
        const readback = request.shotList === list;
        if (readback) {
          // A separate device can change the destination without a storage
          // event. Only this slot needs readback. Keep newer queued edits
          // visible (Q1579).
          request.readingSlot = n;
          stopSurvey();
          closeGrid();
          renderKeys();
          showPoseLabel();
          let delay = 1000;
          try {
            while (request === bridgeRequest && request.shotList === list) {
              const fresh = await readShots(request);
              if (request !== bridgeRequest || request.shotList !== list) break;
              if (fresh) {
                request.savedShots[index] = fresh[index];
                if (current()) shots[index] = fresh[index];
                break;
              }
              if (current())
                setStatus(
                  `Shot ${n} not saved. Retrying the saved shot lookup.`,
                  true,
                );
              await sleep(delay);
              delay = Math.min(2 * delay, 30000);
            }
          } finally {
            delete request.readingSlot;
            if (request === bridgeRequest) renderKeys();
          }
        } else {
          stopSurvey();
          closeGrid();
          renderKeys();
          showPoseLabel();
        }
        // A readback the list replaced mid-way leaves the status to that
        // replacement.
        if (current() && (!readback || request.shotList === list)) {
          shots[index] = request.savedShots[index];
          setStatus(
            stopped ? stoppedStatus : `Shot not saved: ${e.message}`,
            true,
          );
          renderKeys();
        }
        await aimCheck;
        return;
      }
      if (!current()) return;
      shots[index] = request.savedShots[index];
      setStatus(`Shot not saved: ${e.message}`, true);
      renderKeys();
      return;
    }
    request.savedShots[index] = shot;
    return finish(before);
  }
  // Returns true only when the slot still contains the timed-out write.
  async function settleTimeout(id, e, before) {
    let applied, fresh;
    let retryDelay = 1000;
    while (request === bridgeRequest) {
      applied ??= await abandonShotSave(id);
      if (request !== bridgeRequest) return false;
      fresh = await readShots(request);
      if (request !== bridgeRequest) return false;
      if (applied !== undefined && fresh) break;
      setStatus(
        `Shot ${n} save unconfirmed. Waiting for the bridge before sending queued edits.`,
      );
      await sleep(retryDelay);
      retryDelay = Math.min(retryDelay * 2, 30000);
    }
    if (request !== bridgeRequest) return false;
    // Refresh confirmed state while keeping later queued edits visible.
    for (let i = 0; i < MAX_SHOTS; i++) {
      request.savedShots[i] = fresh[i];
      const waiting = pending[i] - (i === index ? 1 : 0);
      if (!waiting && (i !== index || current())) shots[i] = fresh[i];
    }
    renderKeys();
    // The bridge forgets applied ids after a restart, so judge the outcome
    // from the list it just returned, not the bare flag (Q1196).
    const same = (a, b) =>
      JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
    if (sameShot(fresh[index], definition)) {
      if (!current()) return false;
      if (frame && !applied && sameShot(storedDefinition(before), definition)) {
        setStatus(
          `Shot ${n} save unconfirmed. The bridge already had this shot.`,
          true,
        );
        return false;
      }
      return true;
    }
    if (!current()) return false;
    if (applied || !same(fresh[index], before)) {
      // An applied write can already have been superseded by another device
      // or API client, with no local thumbnail record to notify this browser.
      if (atSlot === n) atSlot = 0;
      setStatus(
        applied
          ? `Shot ${n} save superseded by another write. Reloaded from the bridge.`
          : `Shot ${n} was changed by another write. Reloaded from the bridge.`,
      );
      renderKeys();
      return false;
    }
    setStatus(`Shot ${n} not saved: ${e.message}.`, true);
    return false;
  }
  async function finish(before) {
    let persisted = false;
    try {
      persisted = await updatePicture(before);
    } catch {
      // The bridge already accepted the edit. Report the picture failure
      // and highlight the confirmed position even if the cache threw (Q872).
    }
    if (!current()) return;
    atSlot = shot ? n : 0;
    setStatus(
      persisted
        ? shot
          ? `Shot ${n} saved: ${shot.name}.`
          : `Shot ${n} cleared.`
        : `Shot ${n} ${shot ? 'saved' : 'cleared'} on the bridge, but its picture change could not be saved in browser storage.`,
      !persisted,
    );
    renderKeys();
  }
  async function updatePicture(before) {
    if (!current()) return;
    edit.pending = false;
    const candidate = edit.candidate;
    edit.candidate = null;
    // Tell other tabs which view this slot no longer means, before its
    // picture changes (Q869). Saving the pose a slot already had keeps it.
    const old = poseKey(before ?? CENTER);
    const target = poseKey(shot ?? CENTER);
    const sameSavedPose = before && shot && old === target;
    const pictureEdit = {
      at: captureStamp(),
      shot,
      result: target, // the view the slot means after this edit (Q1122)
      pose: old === target ? null : old,
      clear: !shot,
      withoutFrame: !frame && !sameSavedPose,
      ...(shot && !frame && { target, since: cap }),
    };
    const persisted = await writeEdit(picsKey(), n, pictureEdit);
    // A newer SET can queue while this tab's confirmed clear waits for
    // storage space. Its proof check must recognize our own edit marker.
    if (persisted && request.shotList === list)
      request.knownShotEdits[index] = JSON.stringify(pictureEdit);
    if (!current()) return;
    // The bridge has acknowledged this edit. Let the next POST proceed while
    // the picture waits for its own lock or for space in browser storage.
    if (!shot || !frame) stageShotPic(n, pictureEdit);
    if (frame && shot && (!candidate || candidate.cap < cap)) {
      // These pixels belong to their captured pose even if the slot changed
      // during the save. Never derive their pose from its current definition.
      rememberShotPic(
        [{ n, pose: frame.pose, edit: null }],
        frame.blob,
        request,
        frame,
        () => !request.trip && current(),
        async () => (await checkFrame()) === 'matched',
      );
    } else {
      if (shot && candidate) stageShotPic(n, candidate);
      reconcileShotPics();
    }
    return persisted;
  }
  // A rejected write must not poison the queue: the next edit still runs.
  request.shotWrite = (request.shotWrite ?? Promise.resolve())
    .then(write)
    .catch(() => {})
    .finally(() => {
      pending[index]--;
      if (edit.pending && current()) delete request.slotEdits[index];
      if (
        request === bridgeRequest &&
        !pending[index] &&
        request.knownShotEdits[index] !== JSON.stringify(readEdit(picsKey(), n))
      )
        reconcileShotPics();
    });
}
$('shotForm').onsubmit = (e) => {
  e.preventDefault();
  const n = naming,
    name = $('shotName').value.trim().slice(0, 24);
  if (n && !namingCurrent(n)) return;
  closeName();
  // Saving the current view needs a measured pose; clearing never does (Q1462).
  if (n && name && poseLost(bridgeRequest)) {
    setStatus(
      `Shot ${n} not saved. ${lostPoseLine(bridgeRequest, 'saving this view')}`,
      true,
    );
    renderKeys();
    return;
  }
  if (n && name) storeShot(n, { name, pan, tilt, crop });
};
$('shotClear').onclick = () => {
  const n = naming;
  if (n && !namingCurrent(n)) return;
  closeName();
  if (n) storeShot(n, null);
};
$('shotCancel').onclick = () => {
  closeName();
  setStatus('Nothing saved.');
};
$('shotForm').onkeydown = (e) => {
  if (e.key !== 'Escape') return;
  e.preventDefault();
  e.stopPropagation();
  $('shotCancel').click();
};
for (const b of document.querySelectorAll('#keys [data-slot]'))
  b.onclick = () => pressSlot(+b.dataset.slot);
$('keySet').onclick = () => setMode(!setting);
// Letter shortcuts follow the letter typed, as labeled, in any keyboard
// layout; digits keep their physical keys (Q1403).
const letter = (e) => (e.key?.length === 1 ? e.key.toLowerCase() : '');
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('grid').hidden) {
    e.preventDefault();
    $('gridClose').click();
    return;
  }
  if (
    !connected ||
    e.metaKey ||
    e.ctrlKey ||
    e.altKey ||
    ['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName)
  )
    return;
  const m = /^(?:Digit|Numpad)([1-9])$/.exec(e.code);
  if (m) {
    e.preventDefault();
    pressSlot(+m[1]);
  } else if (letter(e) === 'a') {
    e.preventDefault();
    if (!e.repeat) survey(true);
  } else if (letter(e) === 's') {
    e.preventDefault();
    if (!e.repeat) setMode(!setting);
  } else if (e.key === 'Escape' && setting) setMode(false);
});
{
  let from = null;
  const m = $('model'),
    PX_PER_STEP = 3; // pixels of drag for one step of aim
  const clampTo = (n, axis) =>
    limits
      ? Math.max(limits[axis + 'Min'], Math.min(limits[axis + 'Max'], n))
      : Math.max(
          axis === 'pan' ? -60 : -40,
          Math.min(axis === 'pan' ? 60 : 40, n),
        );
  const captured = new Set();
  const capture = (e) => {
    m.setPointerCapture(e.pointerId);
    captured.add(e.pointerId);
  };
  // The preview ends without a release (canceled, capture lost, or dropped):
  // the pointerdown already stopped any drag steps (aimRun), so no motion
  // owner is left to clear the interrupted target and moving color, unless
  // the bridge has accepted a trip, which a canceled preview cannot cancel
  // (Q1206), or newer motion has claimed the camera since the press (Q1386).
  // A later stationary click then starts from the real pose, not the
  // abandoned target (Q1382, Q1386). The preview never moved the camera, so
  // the pose is only drawn, never saved or posted (Q1378).
  const endPreview = (held = from) => {
    from = null;
    if (
      held?.request === bridgeRequest &&
      held.run === aimRun &&
      !bridgeRequest.trip
    ) {
      aim = null;
      scene?.setMoving(false);
    }
    renderPose(true);
  };
  m.addEventListener('lostpointercapture', (e) => {
    captured.delete(e.pointerId);
    if (from?.pointerId === e.pointerId) endPreview();
  });
  let modelRun = null; // the aimRun of the last released drag's steps
  // Something now covers the camera, or its connection ended: forget the held
  // drag and let go of the pointer, so its release sends nothing behind the
  // cover (Q1364, Q1380). Steps of a released drag not sent yet stop too; a
  // step already sent settles on its own reply, and a trip the bridge already
  // accepted keeps its guard, since a drag never owns one (Q1379). Only the
  // drawing changes: the preview never moved the camera, so nothing is saved
  // or posted (Q1378).
  dropModelDrag = (lineEnded) => {
    const held = from;
    from = null;
    for (const id of captured)
      if (m.hasPointerCapture(id)) m.releasePointerCapture(id);
    captured.clear();
    const stepping = !lineEnded && modelRun !== null && modelRun === aimRun;
    modelRun = null;
    if (lineEnded) return; // leaving the line ends its steps and redraws
    if (stepping) cancelAim();
    if (held) endPreview(held);
    else if (stepping) renderPose(true);
  };
  m.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    // Touch may already have implicit capture, including a second finger
    // that does not own the preview. Release it too when Sphere opens.
    if (m.hasPointerCapture(e.pointerId)) captured.add(e.pointerId);
    // Only the primary button (or a touch or pen contact) aims the camera,
    // as on the pad: a secondary-button drag sends nothing (Q1391).
    if (e.button !== 0) return;
    // A preview whose capture was released before it took effect fires no
    // lostpointercapture: retire it, so it never swallows this press
    // (Q1386, Q1397). The line check is only defensive: bridgeRequest is
    // reassigned only after leaveAimSession, whose dropModelDrag(true)
    // already cleared any held preview (Q1378), so it can never be true
    // here (Q1389, Q1395).
    if (
      from &&
      (from.request !== bridgeRequest || !m.hasPointerCapture(from.pointerId))
    ) {
      const old = from.pointerId;
      captured.delete(old);
      if (m.hasPointerCapture(old)) m.releasePointerCapture(old);
      endPreview();
    }
    if (from) return;
    if (!aimReady()) {
      // A pending reply blocks new movement, but a second touch can still
      // cancel the remaining unsent steps of a drag. Capture it so its
      // cancellation stays on the model, without starting another preview.
      if (
        connected &&
        bridgeRequest?.ready &&
        !bridgeRequest.trip &&
        moveReplyPending(bridgeRequest) &&
        aim
      ) {
        cancelAim();
        capture(e);
        showPose(true);
      }
      return;
    }
    const previousAim = aim;
    cancelAim(); // stop sending the steps of an earlier drag
    from = {
      pointerId: e.pointerId,
      request: bridgeRequest,
      run: aimRun,
      pan,
      tilt,
      x: e.clientX,
      y: e.clientY,
      p: previousAim ? previousAim.p : pan,
      t: previousAim ? previousAim.t : tilt,
    };
    capture(e);
  });
  // Another control (the pad, a key, a shot) moved or claimed the camera
  // while the model was held: the preview's starting pose is history, and
  // releasing it would undo that move (Q1388).
  const overtaken = () =>
    from.run !== aimRun || from.pan !== pan || from.tilt !== tilt;
  const target = (e) => ({
    p: clampTo(Math.round(from.p + (e.clientX - from.x) / PX_PER_STEP), 'pan'),
    t: clampTo(Math.round(from.t - (e.clientY - from.y) / PX_PER_STEP), 'tilt'),
  });
  // The owner still holds the model's capture (through its own pointerup).
  // Capture released before it took effect fires no lostpointercapture, so
  // check it here: an interrupted preview never resumes (Q1386).
  const ownsPreview = (e) => {
    if (from?.pointerId !== e.pointerId || from.request !== bridgeRequest)
      return false;
    if (!overtaken() && m.hasPointerCapture(e.pointerId)) return true;
    endPreview();
    return false;
  };
  m.addEventListener('pointermove', (e) => {
    if (!ownsPreview(e)) return;
    const t = target(e);
    scene?.setPose(t.p * degPer(), t.t * degPerTilt(), true);
  });
  m.addEventListener('pointerup', (e) => {
    if (!ownsPreview(e)) return;
    const t = target(e);
    from = null;
    const before = aimRun;
    aimTo(t.p, t.t);
    // aimTo claims its run synchronously, or returns without moving.
    modelRun = aimRun === before + 1 ? aimRun : null;
  });
  m.addEventListener('pointercancel', (e) => {
    if (ownsPreview(e)) endPreview();
  });
}

$('night').onchange = async () => {
  const request = connected;
  if (!request) return;
  const mode = $('night').checked ? 'night' : 'auto';
  try {
    const r = await cameraFetch(request, '/api/night', {
      method: 'POST',
      body: JSON.stringify({ mode }),
    });
    const j = await r.json();
    if (request !== connected) return;
    if (!r.ok) throw new Error(j.error);
    showNight(j.mode);
    foley.softClick();
    setStatus(
      `${glass.line(j.mode === 'night' ? 'nightOn' : 'nightAuto')} Night vision: ${j.mode}.`,
    );
  } catch (e) {
    if (request !== connected) return;
    $('night').checked = !$('night').checked;
    setStatus(`Night vision change failed: ${e.message}`, true);
  }
};

// Digital zoom: a slider (centered crop) or a dragged box on the picture; the bridge crops the 1080p snapshot.
function renewSnapshotController(request) {
  request.snapshotController.abort();
  request.snapshotController = new AbortController();
}
function queueZoomSnapshot() {
  const request = bridgeRequest;
  if (!request?.snapshotReady) return;
  renewSnapshotController(request);
  stopLive();
  displayGeneration++;
  scheduleSnapshot(150, false);
}
// The zoom the range would hold for a value: its own min, max and step.
function rangeZoom(value) {
  const range = $('zoom').cloneNode();
  range.value = value;
  return range.valueAsNumber;
}
// The middle of the requested crop, or of the whole picture.
const cropCenter = (c = crop) =>
  c ? [c[0] + c[2] / 2, c[1] + c[3] / 2] : [0.5, 0.5];
function setZoom(value, cx = 0.5, cy = 0.5) {
  // The range applies its own min, max and step to slider and box selections.
  const slider = $('zoom');
  slider.value = value;
  const zoom = slider.valueAsNumber;
  const size = 1 / zoom;
  const origin = (center) => Math.min(1 - size, Math.max(0, center - size / 2));
  crop = zoom === 1 ? null : [origin(cx), origin(cy), size, size];
  $('zoomOut').textContent = `${zoom}x`;
  syncZoomPan();
}
// The zoomed area moves only while there is one, and never moves the camera.
function syncZoomPan() {
  for (const b of $('zoomPan').querySelectorAll('button'))
    b.disabled = !connected || !crop;
}
// One keyboard or click step shifts the crop by a twentieth of the picture,
// so any center a box could pick is reachable without a pointer (Q1494).
const ZOOM_PAN_STEP = 0.05;
for (const b of $('zoomPan').querySelectorAll('button'))
  b.onclick = () => {
    if (!crop || !connected) return;
    const [x, y, w, h] = crop;
    const shift = (v, d, size) =>
      Math.round(
        Math.min(1 - size, Math.max(0, v + d * ZOOM_PAN_STEP)) * 10000,
      ) / 10000;
    const next = [
      shift(x, Number(b.dataset.dx), w),
      shift(y, Number(b.dataset.dy), h),
      w,
      h,
    ];
    if (next[0] === x && next[1] === y) {
      setStatus('The zoomed area is already at that edge of the picture.');
      return;
    }
    crop = next;
    queueZoomSnapshot();
  };
$('zoom').oninput = () => {
  // A new zoom level keeps the area chosen by a box or the arrows (Q1494).
  setZoom($('zoom').valueAsNumber, ...cropCenter());
  queueZoomSnapshot();
};
$('zoomReset').onclick = () => {
  setZoom(1);
  queueZoomSnapshot();
};
let drag = null;
const stage = $('stage');
// Disconnects and new sources drop a camera frame held for the selection.
function discardDrag() {
  if (drag && stage.hasPointerCapture(drag.pointerId))
    stage.releasePointerCapture(drag.pointerId);
  drag = null;
  $('box').hidden = true;
}
// The pointer lifted or was cancelled: show the camera frame that arrived
// during the selection, if its display still owns the stage (Q1490).
function endDrag() {
  const deferred = drag?.deferred;
  discardDrag();
  if (
    deferred &&
    deferred.generation === displayGeneration &&
    deferred.request === bridgeRequest &&
    connected &&
    !liveOn
  )
    showImage(...deferred.show);
}
function dragPoint(e) {
  const { left, top, width, height } = drag;
  return [
    Math.min(width, Math.max(0, e.clientX - left)),
    Math.min(height, Math.max(0, e.clientY - top)),
  ];
}
stage.addEventListener('pointerdown', (e) => {
  const snap = $('snap');
  if (drag || !connected || snap.hidden || !snap.naturalWidth) return;
  // Controls over the picture (grid tiles, questions, arrows) keep their clicks.
  if (e.target.closest('button, input, form, .shotgrid, .stripview')) return;
  // A legacy Tape image could already be zoomed: mapping a box through the
  // full sensor could zoom out (Q1493).
  if (!displayedCropKnown) {
    setStatus(legacyFramingLine, true);
    return;
  }
  // object-fit: contain centers the picture inside the image element.
  const rect = snap.getBoundingClientRect();
  const scale = Math.min(
    rect.width / snap.naturalWidth,
    rect.height / snap.naturalHeight,
  );
  const width = snap.naturalWidth * scale,
    height = snap.naturalHeight * scale;
  const offsetX = (rect.width - width) / 2,
    offsetY = (rect.height - height) / 2;
  const left = rect.left + offsetX,
    top = rect.top + offsetY;
  const x = e.clientX - left,
    y = e.clientY - top;
  if (x < 0 || y < 0 || x > width || y > height) return;
  drag = {
    pointerId: e.pointerId,
    left,
    top,
    width,
    height,
    offsetX,
    offsetY,
    x,
    y,
  };
  stage.setPointerCapture(e.pointerId);
});
stage.addEventListener('pointermove', (e) => {
  if (e.pointerId !== drag?.pointerId) return;
  const [x, y] = dragPoint(e);
  const box = $('box');
  box.hidden = false;
  Object.assign(box.style, {
    left: `${drag.offsetX + Math.min(x, drag.x)}px`,
    top: `${drag.offsetY + Math.min(y, drag.y)}px`,
    width: `${Math.abs(x - drag.x)}px`,
    height: `${Math.abs(y - drag.y)}px`,
  });
});
stage.addEventListener('pointerup', (e) => {
  if (e.pointerId !== drag?.pointerId) return;
  const [x, y] = dragPoint(e);
  const { x: startX, y: startY, width, height } = drag;
  // The box was drawn on the picture still on stage, before any held frame.
  const [sx, sy, sw, sh] = displayedCrop ?? [0, 0, 1, 1];
  endDrag();
  const w = Math.abs(x - startX) / width,
    h = Math.abs(y - startY) / height;
  if (w < 0.04 || h < 0.04) return;
  setZoom(
    1 / Math.max(w * sw, h * sh),
    sx + ((x + startX) / (2 * width)) * sw,
    sy + ((y + startY) / (2 * height)) * sh,
  );
  queueZoomSnapshot();
});
for (const type of ['pointercancel', 'lostpointercapture'])
  stage.addEventListener(type, (e) => {
    if (e.pointerId === drag?.pointerId) endDrag();
  });

// Info and settings: read-only facts, plus the safe writes (image, microphone, clock).
const sliders = {
  brightness: 's-brightness',
  contrast: 's-contrast',
  saturation: 's-saturation',
  sharpness: 's-sharpness',
};
function fill(info) {
  const model = info.system?.model;
  $('device').textContent = model ? `Rig: ${model.replace(/ \(.*/, '')}` : '';
  $('device').hidden = !model;
  const rows = [];
  const add = (k, v) =>
    v !== undefined && v !== null && rows.push([k, String(v)]);
  add('Type', info.system?.type);
  add('Model', info.system?.model);
  add('Software', info.system?.version);
  if (info.network) {
    add('Network link', info.network.link);
    add('Address mode', info.network.mode);
    add('IP address', info.network.ip?.addr);
    add('Netmask', info.network.ip?.mask);
    add('DNS', info.network.dns?.join(', '));
  }
  add('Camera clock (UTC)', info.date?.utc);
  if (info.disk) {
    add('SD card', info.disk.stat);
    add('SD size (MB)', info.disk.size);
  }
  const i = info.image;
  if (i) {
    add(
      'Picture',
      `${i.resolution.width}x${i.resolution.height} at ${i.framerate} fps (sensor setting; snapshots are 1080p)`,
    );
    add('Night mode', i.mode);
    add('Exposure', i.exposure);
    add('Wide dynamic range', i.wdr);
    add('Backlight compensation', i.backlight);
    add('White balance', i.whiteBalance);
  }
  add(
    'Microphone',
    info.mic && (info.mic.silent ? 'muted' : `level ${info.mic.level}`),
  );
  add('Alerts', info.alerts && (info.alerts.enabled ? 'on' : 'off'));
  $('infoList').replaceChildren(
    ...rows.flatMap(([k, v]) => {
      const dt = document.createElement('dt'),
        dd = document.createElement('dd');
      dt.textContent = k;
      dd.textContent = v;
      return [dt, dd];
    }),
  );
  if (i) for (const [k, id] of Object.entries(sliders)) setSlider(id, i[k]);
  if (info.mic) setSlider('s-mic', info.mic.level);
}
function clearRig() {
  $('device').hidden = true;
  $('device').textContent = '';
  for (const id of [...Object.values(sliders), 's-mic']) {
    $(id).value = $(id).defaultValue;
    $(id).nextElementSibling.textContent = '--';
  }
  $('sayVoice').options.length = 1; // Keep the bridge's default voice.
  $('infoList').replaceChildren(
    ...[
      'Type',
      'Model',
      'Software',
      'Network link',
      'IP address',
      'Camera clock (UTC)',
      'SD card',
      'Picture',
      'Night mode',
      'Microphone',
      'Alerts',
    ].flatMap((k) => {
      const dt = document.createElement('dt'),
        dd = document.createElement('dd');
      dt.textContent = k;
      dd.textContent = '--';
      return [dt, dd];
    }),
  );
}
function setSlider(id, v) {
  if (v === undefined) return;
  $(id).value = v;
  $(id).nextElementSibling.textContent = v;
}
async function loadInfo(request, announce = true) {
  if (!request || request !== connected) return;
  if (announce) setStatus('Looking the rig over...');
  try {
    const r = await cameraFetch(request, '/api/info', {
      signal: request.line.signal,
    });
    const j = await r.json();
    if (request !== connected) return;
    if (!r.ok) throw new Error(j.error);
    fill(j);
    if (announce) setStatus('Rig read. Everything on the sheet.');
  } catch (e) {
    if (request !== connected || !announce) return;
    setStatus(`Could not read camera info: ${e.message}`, true);
  }
}
$('infoLoad').onclick = () => loadInfo(connected);
async function write(path, body, done, request = connected) {
  if (!request) return;
  try {
    const r = await cameraFetch(request, path, {
      method: 'POST',
      body: JSON.stringify(body),
    });
    const j = await r.json();
    if (request !== connected) return;
    if (!r.ok) throw new Error(j.error);
    setStatus(done);
    return j;
  } catch (e) {
    if (request !== connected) return;
    setStatus(`Change failed: ${e.message}`, true);
    loadInfo(request);
  }
}
for (const [k, id] of Object.entries(sliders)) {
  $(id).oninput = () => {
    $(id).nextElementSibling.textContent = $(id).value;
  };
  $(id).onchange = () =>
    write('/api/image', { [k]: +$(id).value }, `${k} set to ${$(id).value}.`);
}
$('s-mic').oninput = () => {
  $('s-mic').nextElementSibling.textContent = $('s-mic').value;
};
$('s-mic').onchange = () =>
  write(
    '/api/mic',
    { level: +$('s-mic').value },
    `Microphone level set to ${$('s-mic').value}.`,
  );
$('clock').onclick = async () => {
  const request = connected;
  const j = await write(
    '/api/clock',
    {},
    'Camera clock set from this computer (UTC).',
    request,
  );
  if (j) await loadInfo(request);
};

// Tabs (WAI-ARIA tabs pattern): arrows, Home and End move between them; the last one is remembered.
const tabEls = [...document.querySelectorAll('[role=tab]')];
const tabNow = () =>
  tabEls.find((t) => t.getAttribute('aria-selected') === 'true').dataset.tab;
function selectTab(id, focus) {
  if (!tabEls.some((t) => t.dataset.tab === id)) id = 'uplink';
  for (const t of tabEls) {
    const on = t.dataset.tab === id;
    t.setAttribute('aria-selected', String(on));
    t.tabIndex = on ? 0 : -1;
    $(t.getAttribute('aria-controls')).hidden = !on;
    if (on && focus) t.focus();
  }
  store.set('gm-tab', id);
}
tabEls.forEach((t, i) => {
  t.onclick = () => selectTab(t.dataset.tab);
  t.onkeydown = (e) => {
    const to = {
      ArrowRight: (i + 1) % tabEls.length,
      ArrowLeft: (i + tabEls.length - 1) % tabEls.length,
      Home: 0,
      End: tabEls.length - 1,
    }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    selectTab(tabEls[to].dataset.tab, true);
  };
});
selectTab(store.get('gm-tab', 'uplink'));
$('uplinkState').onclick = () => selectTab('uplink', true);
$('demoHelp').onclick = () => selectTab('uplink', true);

// Glassmouth says: speak through the camera's speaker (one line at a time; the bridge queues them).
async function loadVoices(request) {
  try {
    const r = await cameraFetch(request, '/api/voices', {
      signal: request.line.signal,
    });
    const j = await r.json();
    if (request !== connected || !r.ok) return;
    for (const v of j.voices || []) {
      const o = document.createElement('option');
      o.value = o.textContent = v;
      $('sayVoice').append(o);
    }
  } catch {
    // The default voice is available even if the list could not be read.
  }
}
$('sayChime').oninput = () => {
  $('sayChimeOut').textContent = (+$('sayChime').value).toFixed(3);
};
$('sayLevel').oninput = () => {
  $('sayLevelOut').textContent = (+$('sayLevel').value).toFixed(3);
};
// A pending POST belongs to this document. Once accepted, its ID can also
// survive a reload in this tab, under a fingerprint of the exact connection.
const pendingSays = new Map();
let sayOrder = 0;
// A job that ends while no Jack-in shows it leaves pendingSays, and its tab
// receipt, at once (Q1291). Only its verdict line stays, for its endpoint,
// without its text or credential: the newest few, each shown once to the next
// Jack-in there that connects.
const sayOutcomes = new Map();
const SAY_OUTCOMES_MAX = 4;
const sayReceiptPrefix = 'gm-say:';
const waitingForSay = 'Line open. Waiting for the floor.';
// Shown for a pending job while no fresh status read backs a verdict: after
// Jack out, and on a later Jack-in until its first read lands (Q1310).
const pausedSay = 'Line dropped. The job may still be running.';
const checkingSay = 'Back on the line. Checking on the job.';
// The bridge reports a job's queue index, which reads -1 once the job has
// left the queue for synthesis (src/say.mjs). Show only a real position.
const sayAhead = (ahead) =>
  Number.isSafeInteger(ahead) && ahead >= 0
    ? `Waiting for the floor. ${ahead} ahead.`
    : 'Waiting for the floor.';
async function restoreSay(request) {
  const endpoint = new URL(request.address + '/api/say', document.baseURI);
  endpoint.hash = ''; // Fetch omits the fragment from the request.
  const identity = JSON.stringify([endpoint.href, request.credential]);
  request.sayIdentity = identity;
  request.sayPlace = endpoint.href;
  try {
    const digest = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(identity),
    );
    if (request !== bridgeRequest) return;
    request.sayReceiptKey =
      sayReceiptPrefix + btoa(String.fromCharCode(...new Uint8Array(digest)));
    const id = sessionStorage.getItem(request.sayReceiptKey);
    if (id && !pendingSays.has(identity)) {
      // This receipt predates any submission from this document.
      const job = {
        ...sayOwner(request),
        id,
        order: 0,
        line: waitingForSay,
      };
      pendingSays.set(identity, job);
      followInactiveSay(job);
    }
  } catch {
    /* Storage or Web Crypto unavailable: keep following jobs in memory. */
  }
}
// Where a job is tracked, so it can leave that tracking without a Jack-in.
// Only the canonical endpoint (sayPlace), never the address as typed: an alias
// such as /label/../A names the same place without its discarded label (Q1307).
const sayOwner = (request) => ({
  place: request.sayPlace,
  identity: request.sayIdentity,
  receiptKey: request.sayReceiptKey,
});
function storeSayReceipt(key, id) {
  if (!key) return;
  try {
    if (id) sessionStorage.setItem(key, id);
    else sessionStorage.removeItem(key);
  } catch {
    /* private window or storage full */
  }
}
// A job is followed for at most 95 s of elapsed time per Jack-in that owns
// it (about 90 status reads), and no single read, the POST included, may
// hold Speak for more than 10 s (Q1280). A resumed job gets a fresh budget.
const SAY_DEADLINE_MS = 95_000;
const SAY_READ_TIMEOUT_MS = 10_000;
const sayWithin = (job) =>
  Math.min(SAY_READ_TIMEOUT_MS, job.deadline - Date.now());
// A bridge or gateway diagnostic shown live is cut to a short excerpt, so an
// unbroken error string cannot push the camera preview off the page (Q1308).
const SAY_DETAIL_MAX = 160;
const sayDetail = (message) => {
  const text = String(message ?? '');
  return text.length > SAY_DETAIL_MAX
    ? text.slice(0, SAY_DETAIL_MAX - 1) + '…'
    : text;
};
// Only a client error the bridge answers before it queues anything proves
// the line did not go out. A gateway or server error (502, 504 and the like),
// a request timeout or no answer at all can follow an accepted job (Q1309).
const sayRejected = (status) => status >= 400 && status < 500 && status !== 408;
const SAY_UNSURE = 'Speech outcome unknown. It may still go out.';
const quietLine = $('sayStatus').textContent;
function showSay(job, line) {
  job.line = line;
  if (connected?.sayJob === job) {
    $('sayGo').textContent = 'Speak';
    $('sayStatus').textContent = line;
    $('sayGo').disabled = true;
  }
}
function finishSay(job, verdict, liveLine = verdict) {
  if (pendingSays.get(job.identity) !== job) return; // Forget dropped it.
  pendingSays.delete(job.identity);
  storeSayReceipt(job.receiptKey, null);
  const shown = connected?.sayJob === job;
  if (shown) {
    $('sayStatus').textContent = liveLine;
    $('sayGo').disabled = false;
    connected.sayJob = null;
  } else {
    // Scrub the original job too, in case something still holds it (Q1307).
    // Its place and order stay: they fence older verdicts below (Q1303).
    delete job.text;
    delete job.identity;
    delete job.receiptKey;
    delete job.id;
  }

  // Even after a newer verdict is consumed or evicted, a slower POST must
  // not bring back an older verdict. Keep that fence only on unfinished jobs.
  if (job.superseded || sayOutcomes.get(job.place)?.order > job.order) return;
  for (const pending of pendingSays.values()) {
    if (pending.place === job.place && pending.order < job.order)
      pending.superseded = true;
  }
  sayOutcomes.delete(job.place);
  if (!shown) {
    // Keep only the verdict, in a fresh record under the canonical endpoint:
    // no text, credential, typed address or anything derived from them
    // (Q1307), and only page-owned text, never a bridge diagnostic (Q1305).
    sayOutcomes.set(job.place, { order: job.order, line: verdict });
    if (sayOutcomes.size > SAY_OUTCOMES_MAX)
      sayOutcomes.delete(sayOutcomes.keys().next().value);
  }
}
// A bridge switch must not strand a receipt before its first status read
// (Q1599). Follow each accepted job once, by its exact connection identity,
// even while another connection owns the page. Jack out still pauses reads
// on the last selected connection. Only a terminal status retires an inactive
// job: a queue, an outage or elapsed time cannot prove it no longer needs its
// draft and credential. Reuse finishSay's scrubbing and four-verdict cap.
async function followInactiveSay(job) {
  if (job.following) return;
  const pending = () => pendingSays.get(job.identity) === job;
  // poseRequest keeps the last selection even after Jack out closes its line.
  const selected = () => poseRequest?.sayIdentity === job.identity;
  job.following = true;
  try {
    while (pending() && !selected()) {
      await sleep(1000);
      if (!pending() || selected()) return;
      try {
        const [address, credential] = JSON.parse(job.identity);
        const status = await bridgeJson(
          `/${encodeURIComponent(job.id)}`,
          {},
          SAY_READ_TIMEOUT_MS,
          { address, credential },
        );
        // A reconnect owns its own fresh reading; Forget may have dropped it.
        if (pending() && !selected()) settleSay(job, status);
      } catch {
        // An unreachable bridge may still be speaking. Keep de-duplication.
      }
    }
  } finally {
    delete job.following;
  }
}
function settleSay(job, status) {
  const shown = connected?.sayJob === job;
  if (status.status === 'done' || status.status === 'canceled') {
    const done = status.status === 'done';
    finishSay(
      job,
      done ? 'Done. Said it.' : 'Speech canceled before playback.',
    );
    if (shown) {
      if (done) snd.sfx.relay();
      if ($('sayText').value.trim() === job.text) $('sayText').value = '';
    }
  } else if (status.status === 'failed' && status.outcome === 'unknown') {
    // A later Jack-in keeps only the page-owned warning, without the diagnostic.
    finishSay(
      job,
      'Speech outcome unknown. Part of the line may have played. Sending again starts from the beginning.',
      status.error
        ? `Speech outcome unknown. ${sayDetail(status.error)}.`
        : undefined,
    );
    if (shown) {
      if (job.text && $('sayText').value.trim() === job.text)
        $('sayGo').textContent = 'Repeat from start';
      snd.sfx.error();
    }
  } else if (status.status === 'failed') {
    finishSay(
      job,
      "Line's busy. It did not go out.",
      `Line's busy. It did not go out (${sayDetail(status.error || status.status)}).`,
    );
    if (shown) snd.sfx.error();
  } else return false;
  return true;
}
async function resumeSay(request, restart = false) {
  const job = request.sayJob;
  if (restart) job.deadline = Date.now() + SAY_DEADLINE_MS;
  // A reading from an earlier Jack-in (On air., a queue position) is stale
  // until this one's first read confirms it (Q1310).
  showSay(job, restart && job.id ? checkingSay : job.line);
  if (!job.id) return;
  try {
    for (;;) {
      await sleep(1000);
      if (request !== connected) return;
      if (Date.now() >= job.deadline) break;
      // Jack out or a newer Jack-in closes this read; the job stays pending.
      const s = await lineJson(
        request,
        `/api/say/${encodeURIComponent(job.id)}`,
        sayWithin(job),
      );
      if (request !== connected) return;
      if (s.status === 'speaking') showSay(job, 'On air.');
      else if (s.status === 'queued') showSay(job, sayAhead(s.ahead));
      else if (settleSay(job, s)) return;
      else throw new Error('unrecognized speech status');
    }
    throw new Error('no word back from the rig');
  } catch (err) {
    if (request !== connected || request.line.signal.aborted) return;
    finishSay(
      job,
      'Speech outcome unknown.',
      `Speech outcome unknown. ${sayDetail(err.message)}.`,
    );
    snd.sfx.error();
  }
}
$('sayText').addEventListener('input', () => {
  $('sayGo').textContent = 'Speak';
});
$('sayForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const request = connected;
  const text = $('sayText').value.trim();
  if (!request || !text || request.sayJob) return;
  const job = {
    ...sayOwner(request),
    order: ++sayOrder,
    text,
    deadline: Date.now() + SAY_DEADLINE_MS,
  };
  request.sayJob = job;
  pendingSays.set(request.sayIdentity, job);
  showSay(job, glass.line('say'));
  try {
    // Not owned by the line: a receipt that lands after Jack out still names
    // the job a later Jack-in can resume (Q1278).
    const receipt = await bridgeJson(
      '/api/say',
      {
        method: 'POST',
        body: JSON.stringify({
          text,
          voice: $('sayVoice').value || undefined,
          level: +$('sayLevel').value,
          chimeLevel: +$('sayChime').value,
        }),
      },
      sayWithin(job),
      request,
    );
    if (typeof receipt?.id !== 'string' || !receipt.id)
      throw new Error('no speech job ID');
    // Forget can discard this POST while its receipt is still on the wire.
    if (pendingSays.get(request.sayIdentity) !== job) return;
    job.id = receipt.id;
    storeSayReceipt(job.receiptKey, job.id);
    job.line = waitingForSay;
    followInactiveSay(job);
    if (connected?.sayJob === job) {
      snd.sfx.relay();
      resumeSay(connected);
    }
  } catch (err) {
    const reason = sayRejected(err.status) ? "Line's busy." : SAY_UNSURE;
    if (connected?.sayJob === job) snd.sfx.error();
    finishSay(job, reason, `${reason} ${sayDetail(err.message)}`.trim());
  }
});

// The photo sphere (sphere.js, sphereView.js): every picture the camera takes is painted where it points,
// live while Find limits and Sweep run. Needs the lens Find limits measures; during a Find limits run it
// paints with a provisional lens (60 degrees wide, steps from the shifts so far) and repaints the run's
// pictures with the final one.
var sphereObj = null,
  sphereKeep = null,
  sphereView = null,
  sphereLoading = null,
  sphereWanted = false,
  liveLens = null, // the newest picture's pose and provisional lens during a run
  sweeping = false,
  sweepController = null; // aborts the running sweep's picture read (Q1198)
// Whatever ends a sweep also closes its picture request, even one whose
// headers or body stalled; the next aimRun check alone would never run.
function cancelSweep() {
  sweepController?.abort();
}
function sphereNow() {
  if (!sphereObj) {
    sphereObj = sph.createSphere();
    sphereKeep = sph.keep(sphereObj);
  }
  return sphereObj;
}
const calibNow = () =>
  lens && limits ? { ...lens, panDegPerUnit: degPer() } : null;
// A recovered JPEG lens is provisional until its independent journal replay
// finishes. Painting with it would fence that replay and persist the old lens.
const provisionalSphereLens = (request) =>
  request.sphereReplaying && request.pose.sphereCalibration;
const SCAN_RECOVERY_MS = 15000;
const recoveryTimeout =
  'Lens recovery is still pending. Retry the scan shortly.';
async function waitForScanLens(request, current) {
  const deadline = performance.now() + SCAN_RECOVERY_MS;
  while (current() && provisionalSphereLens(request)) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) return false;
    await sleep(Math.min(100, remaining));
  }
  return current() && performance.now() <= deadline;
}
// Paint a picture the camera just took at the estimated pose (not while it is moving, and not zoomed).
function canPaintFrame(request) {
  return (
    request === bridgeRequest &&
    request.ready &&
    request.sphereKey === `gm-sphere:${base}` &&
    !poseLost(request) &&
    !request.trip &&
    !aim &&
    !finding &&
    !provisionalSphereLens(request) &&
    lens &&
    limits
  );
}
function paintFrame(bmp, cap) {
  const sp = sphereNow();
  sp.calib = calibNow();
  return sp.paint(
    bmp,
    pan * degPer(),
    tilt * degPerTilt(),
    lens.fovH,
    lens.fovV,
    cap,
    true,
  );
}
function paintBlob(blob, request, poseCurrent, cap) {
  if (!canPaintFrame(request)) return;
  createImageBitmap(blob)
    .then((bmp) => {
      try {
        if (poseCurrent() && canPaintFrame(request)) paintFrame(bmp, cap);
      } finally {
        bmp.close();
      }
    })
    .catch(() => {});
}
function runFrame(run, f, prov) {
  liveLens = {
    yaw: f.pan * prov.panDegPerUnit,
    pitch: f.tilt * prov.tiltDegPerUnit,
    fovH: prov.fovH,
    fovV: prov.fovV,
  };
  run.sphere.paint(f.bmp, liveLens.yaw, liveLens.pitch, prov.fovH, prov.fovV);
  sphereView?.setPreview(run.sphere);
}
// for tools/fake-room-test.mjs: how many pictures the sphere holds
globalThis.gjSpherePainted = () => sphereObj?.painted ?? 0;
// for tools/sphere-reload-test.mjs: the saved room's exact pixels (Q1218)
globalThis.gjSphereCanvas = () => sphereObj?.canvas ?? null;
// Project offscreen, then replace the room only once every frame is readable.
function repaintRun(sp, res) {
  const { fovH, fovV, panDegPerUnit, tiltDegPerUnit } = res.lens;
  sp.clear();
  sp.calib = res.lens;
  for (const f of res.frames) {
    if (
      !sp.paint(
        f.bmp,
        (f.pan - res.center.pan) * panDegPerUnit,
        (f.tilt - res.center.tilt) * tiltDegPerUnit,
        fovH,
        fovV,
      )
    )
      throw new Error('a calibration picture could not be painted');
  }
  if (!sp.painted) throw new Error('no calibration pictures were painted');
  sphereNow().replaceWith(sp);
}
async function loadSphereView() {
  let m;
  try {
    m = await import('./sphereView.js');
  } catch {
    throw new Error(
      'the 3D view could not load its code; check the connection and try again',
    );
  }
  return m.createView($('stage'), {
    sphere: sphereNow(),
    reduced,
    pose: () => {
      if (stripping) return null; // its estimate is unreliable: leave the view where the person left it
      if (liveLens) return liveLens;
      if (!lens || !limits) return null;
      return {
        yaw: (aim ? aim.p : pan) * degPer(),
        pitch: (aim ? aim.t : tilt) * degPerTilt(),
        fovH: lens.fovH,
        fovV: lens.fovV,
      };
    },
    range: () =>
      lens && limits
        ? {
            yaw0: limits.panMin * degPer(),
            yaw1: limits.panMax * degPer(),
            pitch0: limits.tiltMin * degPerTilt(),
            pitch1: limits.tiltMax * degPerTilt(),
          }
        : null,
    goto: gotoSphere,
    sweep,
    stopSweep: () => {
      cancelAim();
      cancelSweep();
    },
    stopFind: cancelFind,
    stripScan: openStrips,
    exportJpg: downloadPanorama,
    close: closeSphere,
  });
}
function updateCaptionCoverage() {
  const covered = sphereView?.isOpen || !$('grid').hidden;
  $('lastBar').classList.toggle('covered', covered);
  if (!covered && !$('lastBar').hidden) showLastAge();
}
let sphereOpener, restoreCameraInput, sphereOpenRequest;
// Editing a field while Sphere's module still loads cancels that opening: its
// late arrival must not take focus and turn the next letters into camera
// shortcuts (Q1398).
const editable = (el) =>
  el instanceof HTMLElement &&
  (['INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName) ||
    el.isContentEditable);
const dropPendingSphere = (e) => {
  if (!sphereOpenRequest || sphereView?.isOpen || !editable(e.target)) return;
  sphereOpenRequest = null;
  sphereWanted = false;
};
document.addEventListener('focusin', dropPendingSphere, true);
document.addEventListener('beforeinput', dropPendingSphere, true);
// find: the Find limits run asking. Its pending opening is its own only when
// Sphere was not already open or asked for, so canceling that run retires it
// without dropping a Sphere the person wanted anyway (Q1413).
async function openSphere(keyboard = false, find = null) {
  const request = (sphereOpenRequest = {
    opener: document.activeElement,
    find: sphereWanted ? null : find,
  });
  sphereWanted = true;
  // The request alone ends a model drag: Sphere's module may arrive after the
  // pointer is released, and that release must not move the camera (Q1379).
  dropModelDrag();
  // Retire the route at the request. A trip already sent keeps its own guard.
  if (surveyController) {
    cancelAim();
    stopSurvey();
    closeGrid();
    if ($('grid').contains(request.opener))
      request.opener = document.activeElement;
  }
  try {
    sphereLoading ??= loadSphereView();
    sphereView = await sphereLoading;
  } catch (error) {
    sphereLoading = null;
    if (sphereWanted && sphereOpenRequest === request) {
      closeSphere();
      throw error;
    }
    return;
  }
  if (!sphereWanted || sphereOpenRequest !== request) return;
  sphereView.setFinding(!!findRun);
  if (sphereView.isOpen) {
    // Asked again while open (Find limits): show and focus the same preview
    // as a new opening would, and return to the asking control on Close
    // rather than leaving focus on a control that Find disables (Q1401).
    sphereView.setPreview(findRun?.sphere);
    if (request.opener && !sphereView.root.contains(request.opener))
      sphereOpener = request.opener;
    sphereView.reveal(keyboard);
    return;
  }
  sphereView.setPreview(findRun?.sphere);
  sphereOpener = request.opener;
  restoreCameraInput = !$('cameraStage').inert;
  $('cameraStage').inert = true;
  // A pad or arrow key still held from before must not keep stepping the
  // camera behind the panorama (Q1354), and neither may a model drag (Q1364).
  heldKey = null;
  holdStop();
  dropModelDrag();
  sphereView.show(keyboard);
  updateCaptionCoverage();
  $('keySphere').setAttribute('aria-pressed', 'true');
}
function closeSphere() {
  stripOpenRequest = null;
  if (stripView?.isOpen) closeStrips();
  sphereWanted = false;
  sphereOpenRequest = null;
  if (sweeping) {
    cancelAim();
    cancelSweep();
  }
  const wasOpen = sphereView?.isOpen;
  sphereView?.hide();
  if (restoreCameraInput) $('cameraStage').inert = false;
  restoreCameraInput = false;
  updateCaptionCoverage();
  $('keySphere').setAttribute('aria-pressed', 'false');
  if (!wasOpen) return;
  sphereOpener?.focus();
  if (!sphereOpener || document.activeElement === document.body)
    $('keySphere').focus();
  sphereOpener = null;
}
function gotoSphere(yaw, pitch) {
  if (!connected) return setStatus('Jack in first to send the camera there.');
  if (!aimReady() || finding) return;
  if (!lens || !limits)
    return setStatus('Run Find limits first, so the sphere knows its angles.');
  setStatus('Sending the camera to that spot in the sphere.');
  aimTo(Math.round(yaw / degPer()), Math.round(pitch / degPerTilt()), true);
}
async function downloadPanorama(full) {
  const sp = findRun?.sphere ?? sphereNow();
  if (!sp.painted) return sphereView?.note('Nothing painted yet.');
  if (!findRun) sp.calib ??= calibNow();
  try {
    const { blob, name } = await sph.exportPanorama(sp, limits, full);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    sphereView?.note(`Saved ${name}.`);
  } catch {
    sphereView?.note('Could not save the sphere picture. Try again.');
  }
}
// Range shape does not depend on the lens, even while it is recovering.
function validSweepRange() {
  return (
    limits &&
    [
      [limits.panMin, limits.panMax],
      [limits.tiltMin, limits.tiltMax],
    ].every(
      ([min, max]) => Number.isFinite(min) && Number.isFinite(max) && min < max,
    )
  );
}
// Count both axes before allocating either. A narrow lens on a corrupt
// range must not reserve the camera or queue an impractically long scan.
const MAX_SWEEP_STOPS = 1024;
function sweepDimensions() {
  if (!validSweepRange() || !lens) return null;
  const count = (min, max, scale, fov) => {
    const span = (max - min) * scale;
    return Number.isFinite(span) && span > 0 && Number.isFinite(fov) && fov > 0
      ? 1 + Math.ceil(span / (0.8 * fov))
      : NaN;
  };
  const cols = count(limits.panMin, limits.panMax, degPer(), lens.fovH);
  const rows = count(limits.tiltMin, limits.tiltMax, degPerTilt(), lens.fovV);
  return cols * rows <= MAX_SWEEP_STOPS ? { cols, rows } : null;
}
const sweepRangeError =
  'Sweep range is empty or too large. Run Find limits to measure it again.';
// Sweep: visit a grid of angles over the measured range, spaced 0.8 lens widths (and heights), serpentine,
// from the corner nearest the camera; one fast trip and one small picture each.
async function sweep() {
  if (!aimReady() || finding || sweeping || stripping) return;
  if (!lens || !limits)
    return sphereView?.note('Sweep needs the lens: run Find limits first.');
  if (poseLost(bridgeRequest))
    return sphereView?.note('Position unknown: run Find limits first.');
  const request = bridgeRequest;
  const key = `gm-sphere:${base}`;
  if (request.sphereKey !== key) return;
  if (!validSweepRange()) return sphereView?.note(sweepRangeError);
  const pendingLens = provisionalSphereLens(request);
  let dimensions = pendingLens ? null : sweepDimensions();
  if (!pendingLens && !dimensions) return sphereView?.note(sweepRangeError);
  const me = ++aimRun;
  sweeping = me;
  const controller = (sweepController = new AbortController());
  sphereView?.setSweeping(true);
  holdStop();
  const scanOwner = scanTakesCamera();
  const current = () =>
    me === aimRun &&
    bridgeRequest === request &&
    request.sphereKey === key &&
    request.scanActive === scanOwner;
  const axis = (min, max, count) =>
    Array.from(
      { length: count },
      (_, i) => min + (max - min) * (i / (count - 1)),
    );
  try {
    if (pendingLens) {
      sphereView?.note('Waiting for lens recovery before Sweep.');
      if (!(await waitForScanLens(request, current))) {
        if (current()) sphereView?.note(recoveryTimeout);
        return;
      }
      dimensions = sweepDimensions();
      if (!dimensions) return sphereView?.note(sweepRangeError);
    }
    const cols = axis(limits.panMin, limits.panMax, dimensions.cols),
      rows = axis(limits.tiltMin, limits.tiltMax, dimensions.rows);
    if (Math.abs(tilt - rows.at(-1)) < Math.abs(tilt - rows[0])) rows.reverse();
    if (Math.abs(pan - cols.at(-1)) < Math.abs(pan - cols[0])) cols.reverse();
    const total = cols.length * rows.length;
    let n = 0,
      at = { p: pan, t: tilt };
    for (const [r, t] of rows.entries()) {
      const row = r % 2 ? [...cols].reverse() : cols;
      for (const p of row) {
        // anyone else moving the camera (a pad key, a drag) ends the sweep
        if (!current() || pan !== at.p || tilt !== at.t) return;
        const dx = Math.round(p - pan),
          dy = Math.round(t - tilt);
        if (dx || dy) {
          const trip = await travel(dx, dy, me, true, current);
          if (!current()) return;
          if (!trip.reached)
            throw new Error(
              trip.error ?? 'the camera did not reach the requested position',
            );
          if (pan !== at.p + dx || tilt !== at.t + dy)
            throw new Error('the camera did not reach the requested position');
        }
        at = { p: pan, t: tilt };
        // One deadline and this run's signal cover headers, body and decode,
        // so a stalled picture cannot hold the sweep (and its Stop) open.
        await surveyPicture(
          '/api/snapshot.jpg?profile=p1',
          controller.signal,
          Date.now() + SURVEY_SHOT_MS,
          current,
          (bmp) => {
            const sp = sphereNow();
            sp.calib = calibNow();
            if (
              !sp.paint(
                bmp,
                at.p * degPer(),
                at.t * degPerTilt(),
                lens.fovH,
                lens.fovV,
              )
            )
              throw new Error('the picture could not be painted');
          },
        );
        if (!current()) return;
        sphereView?.note(`Sweep: ${++n} of ${total}.`);
        setStatus(`Sweep: ${n} of ${total}.`);
      }
    }
    sphereView?.note('Sweep done: the sphere is filled.');
    setStatus('Sweep done. The sphere is filled.');
  } catch (e) {
    if (current()) {
      sphereView?.note(`Sweep failed: ${e.message}`);
      setStatus(`Lost the angle. Sweep failed: ${e.message}`, true);
    }
  } finally {
    controller.abort();
    if (sweepController === controller) sweepController = null;
    if (sweeping === me) {
      sweeping = false;
      sphereView?.setSweeping(false);
      if (!current()) sphereView?.note('Sweep stopped.');
    }
    scanReleasesCamera(request, scanOwner);
  }
}
// Strip scan (strips.js, stripView.js): a panorama from thin slices of small steps; positions come from the
// pictures, not from the pose estimate.
var stripView = null,
  stripping = false,
  stripController = null;
globalThis.gjStrip = () => stripView?.panorama ?? null;
// Strip scan opens from Sphere. Closing Sphere (or Strip scan) while the
// modules still load voids the request, so a late import cannot cover or
// take focus from whatever replaced Sphere, such as All shots (Q1367).
let stripOpenRequest = null;
async function openStrips() {
  // Find limits owns the preview while it runs: Strip scan's panel would
  // cover the preview's Cancel (Q1411).
  if (finding) return;
  const request = (stripOpenRequest = {});
  if (!stripView) {
    let m, st;
    try {
      [m, st] = await Promise.all([
        import('./stripView.js'),
        import('./strips.js'),
      ]);
    } catch (error) {
      if (stripOpenRequest !== request) return;
      stripOpenRequest = null;
      throw error;
    }
    stripView ??= m.createStripView($('stage'), {
      start: (o) => stripScan(st, o),
      stop: stopStrips,
      download: downloadStrips,
      close: closeStrips,
    });
  }
  if (stripOpenRequest !== request || finding) return;
  stripOpenRequest = null;
  stripView.show();
}
function stopStrips() {
  if (stripping) {
    cancelAim();
    stripController?.abort();
  }
}
function closeStrips() {
  stripOpenRequest = null;
  stopStrips();
  stripView?.hide();
}
async function downloadStrips() {
  const c = stripView?.panorama;
  if (!c) return;
  const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.92)),
    d = new Date(),
    z = (n) => String(n).padStart(2, '0'),
    name = `ghostjack-strips-${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}.jpg`,
    a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  stripView.note(`Saved ${name}.`);
}
async function sendMove(dx, dy, signal, belongs, stripStep) {
  const current = () => !signal.aborted && belongs();
  for (let tries = 0; tries < 5; tries++) {
    while (current() && Date.now() - lastMove < 1100) await sleep(100);
    if (!current()) throw new DOMException('Stopped', 'AbortError');
    lastMove = Date.now();
    try {
      return await trackedMove(bridgeRequest, dx, dy, stripStep, signal);
    } catch (e) {
      if (e.status !== 429) throw e;
    }
    await sleep(400);
  }
  throw new Error('the bridge kept refusing moves');
}
// A picture decode has no signal of its own and can stall after its fetch
// finished. Race it against the scan's cancellation and a deadline; a bitmap
// that arrives after either is closed unused (Q1455).
const STRIP_DECODE_TIMEOUT_MS = 10000;
function decodeStripPicture(blob, signal) {
  return new Promise((resolve, reject) => {
    let open = true;
    const finish = (settle, value) => {
      if (!open) return false;
      open = false;
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      settle(value);
      return true;
    };
    const stop = () =>
      finish(reject, new DOMException('Stopped', 'AbortError'));
    const timer = setTimeout(
      () => finish(reject, new Error('the picture did not decode in time')),
      STRIP_DECODE_TIMEOUT_MS,
    );
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    createImageBitmap(blob).then(
      (bitmap) => {
        if (!finish(resolve, bitmap)) bitmap.close();
      },
      (error) => finish(reject, error),
    );
  });
}
async function stripScan(st, o) {
  if (!aimReady() || finding || sweeping || stripping) return;
  if (stripUnmeasured(bridgeRequest.pose)) {
    const message =
      'Position unknown. Run Find limits before another Strip scan.';
    stripView.note(message);
    setStatus(message, true);
    return;
  }
  const me = ++aimRun;
  stripping = true;
  const controller = (stripController = new AbortController());
  const current = () =>
    me === aimRun &&
    connected &&
    bridgeRequest === request &&
    !controller.signal.aborted;
  updateAimControls();
  stripView.setRunning(true);
  holdStop();
  const request = bridgeRequest,
    scanOwner = scanTakesCamera();
  // The status line stays this scan's until another line replaces it.
  let lastWrite = statusWrites;
  const profile = o.hd ? 'p0' : 'p1';
  const painted = new Map(); // row -> strips already on the sphere
  let stepped = false;
  let lastRows = [];
  let stripStep, finishStep, stripGuard;
  function releaseStep() {
    if (!stripGuard) return;
    request.pose.nudges.delete(stripGuard);
    finishStep();
    stripGuard = undefined;
    stripStep = undefined;
  }
  window.addEventListener('pagehide', stopStrips);
  try {
    if (o.paint && provisionalSphereLens(request)) {
      stripView.note('Waiting for lens recovery before painting the sphere.');
      if (!(await waitForScanLens(request, current))) {
        stripView.note(current() ? recoveryTimeout : 'Strip scan stopped.');
        return;
      }
    }
    // Capture only the settled lens; a later update must not reuse a
    // provisional calibration from before recovery finished.
    const calib = calibNow();
    const tell = (text, bad) => {
      setStatus(text, bad);
      lastWrite = statusWrites;
    };
    const res = await st.stripScan(
      {
        // the camera now and then sends a picture the browser can't decode;
        // ask again instead of ending the scan
        snap: async () => {
          let last;
          for (let i = 0; i < 4; i++) {
            if (!current()) throw new DOMException('Stopped', 'AbortError');
            try {
              const r = await api(`/api/snapshot.jpg?profile=${profile}`, {
                signal: AbortSignal.any([
                  controller.signal,
                  AbortSignal.timeout(10000),
                ]),
              });
              if (!r.ok) throw new Error((await r.json()).error);
              return await decodeStripPicture(
                await r.blob(),
                controller.signal,
              );
            } catch (e) {
              if (!current()) throw e;
              last = e;
              await sleep(300);
            }
          }
          throw last;
        },
        step: async (dx, dy) => {
          if (!current()) throw new DOMException('Stopped', 'AbortError');
          releaseStep();
          stripStep = {};
          stripGuard = new Promise((resolve) => (finishStep = resolve));
          (request.pose.nudges ??= new Set()).add(stripGuard);
          await sendMove(dx, dy, controller.signal, current, stripStep);
          stepped = true;
          if (request === poseRequest) showPoseLabel();
        },
        pose: () => ({ pan, tilt }),
        moved: (dx, dy) => {
          if (!current()) return;
          request.pose.stripSteps = request.pose.stripSteps.filter(
            (step) => step !== stripStep,
          );
          acceptMovement(request, { ...stripStep, dx, dy });
          releaseStep();
          showPose();
        },
        travelBy: async (dx) => {
          if (!current()) return false;
          const result = await travel(
            Math.round(dx),
            0,
            me,
            true,
            current,
            controller.signal,
          );
          return result.reached;
        },
        cancelled: () => !current(),
        // A retired scan still updates its own panel, but the shared status
        // line belongs to whatever replaced it (Q1456).
        note: (t) => {
          stripView.note(t);
          if (current()) tell(t);
        },
        update: (s) => {
          lastRows = s.rows;
          stripView.update(s.rows, false);
          // the sphere above the band fills in slice by slice
          if (
            o.paint &&
            calib &&
            request === bridgeRequest &&
            !poseLost(request)
          )
            st.paintStrips(s.rows, o.step || 4, painted, sphereNow(), calib);
        },
      },
      {
        step: o.step || 4,
        multi: !!o.rows,
        maxRows: 8,
        hd: o.hd,
        tiltPixelsPerUnit:
          lens?.fovV && lens?.tiltDegPerUnit
            ? (h) =>
                (h * Math.tan((lens.tiltDegPerUnit * Math.PI) / 180)) /
                (2 * Math.tan((lens.fovV * Math.PI) / 360))
            : null,
      },
    );
    if (res.cancelled) {
      const message = 'Strip scan stopped. Partial coverage.';
      stripView.note(message);
      if (current() || statusWrites === lastWrite) setStatus(message);
    }
    stripView.update(res.rows, true, res.partial);
  } catch (e) {
    const message = current()
      ? `Strip scan failed: ${e.message} Partial coverage.`
      : 'Strip scan stopped. Partial coverage.';
    if (current() || statusWrites === lastWrite) setStatus(message, current());
    stripView.note(message);
    stripView.update(lastRows, true, true); // keep what was scanned, ready to download
    if (e instanceof UnconfirmedMove) showUnconfirmedMove(request, e.message);
  } finally {
    window.removeEventListener('pagehide', stopStrips);
    releaseStep();
    try {
      // A completed step's bridge receipt and cache must settle before the
      // panel offers another run or a reload replays that displacement.
      if (stepped && request === bridgeRequest && request.ready)
        await saveAim(true);
    } finally {
      stripping = false;
      if (stripController === controller) stripController = null;
      updateAimControls();
      stripView.setRunning(false);
      scanReleasesCamera(request, scanOwner);
    }
  }
}
$('keySphere').onclick = (event) =>
  sphereWanted
    ? closeSphere()
    : openSphere(event.detail === 0).catch((e) => setStatus(e.message, true));
document.addEventListener('keydown', (e) => {
  if (
    e.metaKey ||
    e.ctrlKey ||
    e.altKey ||
    ['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName)
  )
    return;
  if (letter(e) === 'o') {
    e.preventDefault();
    if (!e.repeat) $('keySphere').click();
  } else if (e.key === 'Escape' && stripView?.isOpen) stripView.escape();
  else if (e.key === 'Escape' && sphereWanted) closeSphere();
});

// Find limits: only on the button; steps to each end and back to the middle (limits.js).
const limitsText = () =>
  limits
    ? `Range measured (estimated): pan ${(limits.panMax - limits.panMin) / lim.STEP} steps of ${lim.STEP} (about ${PAN_DEGREES} degrees), tilt ${(limits.tiltMax - limits.tiltMin) / lim.STEP} steps.${lensText()} Find limits again if someone turned the neck by hand.`
    : 'Range not measured. Find limits steps the neck to each end in small steps and looks at the picture to see where it stops.';
const lensText = () =>
  lens
    ? ` Lens about ${Math.round(lens.fovH)}\u00b0 wide; tilt about ${(lens.tiltDegPerUnit * lim.STEP).toFixed(1)}\u00b0 a step.`
    : '';
function showLimitsInfo() {
  if (finding) return;
  $('limitsInfo').textContent = limitsText();
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// keep: hold the small picture (g.bmp) and its 160 x 90 gray (g.hi) for measuring and painting the sphere.
async function grabSmall(keep, signal, expires = Infinity) {
  // Bound headers, body and decode together. A run's cap can end this sooner.
  const controller = new AbortController();
  const stop = () => controller.abort();
  signal?.addEventListener('abort', stop);
  const deadline = Math.min(expires, Date.now() + 20000);
  const check = () => {
    if (controller.signal.aborted || Date.now() >= deadline)
      throw new Error('the picture timed out or was stopped');
  };
  const gone = new Promise((_, reject) => {
    controller.signal.addEventListener('abort', () =>
      reject(new Error('the picture timed out or was stopped')),
    );
  });
  const timer = setTimeout(stop, Math.max(0, deadline - Date.now()));
  if (signal?.aborted) stop();
  try {
    return await Promise.race([
      (async () => {
        check();
        const r = await api('/api/snapshot.jpg?profile=p1', {
          signal: controller.signal,
        });
        check();
        if (!r.ok) throw new Error((await r.json()).error);
        const blob = await r.blob();
        check();
        const bmp = await createImageBitmap(
          blob,
          keep ? { resizeWidth: 480, resizeHeight: 270 } : {},
        );
        let retained = false;
        try {
          check();
          const g = lim.gray(bmp);
          if (!g)
            throw new Error('the browser would not give the picture pixels');
          if (keep) {
            g.hi = lim.grayHi(bmp);
            g.bmp = bmp;
            retained = true;
          }
          return g;
        } finally {
          if (!retained) bmp.close();
        }
      })(),
      gone,
    ]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}
async function sendStep(axis, dir, current, signal) {
  for (let tries = 0; tries < 5; tries++) {
    if (!current()) throw new Error('connection changed');
    const r = await api('/api/move', {
      signal,
      method: 'POST',
      body: JSON.stringify({
        dx: axis === 'pan' ? dir * lim.STEP : 0,
        dy: axis === 'tilt' ? dir * lim.STEP : 0,
        speed: 100,
      }),
    });
    if (!current()) throw new Error('connection changed');
    if (r.status !== 429) {
      if (!r.ok) throw new Error((await r.json()).error);
      // The bridge counts dispatches without a ticket (Q1531).
      return (await r.json().catch(() => null))?.untracked;
    }
    await sleep(400); // one move a second
  }
  throw new Error('the bridge kept refusing moves');
}
// One fast trip for Find limits (back over ground it already covered, and to
// the middle at the end); resolves once two small pictures in a row match.
async function travelFind(axis, units, current, run) {
  const check = () => {
    if (!current()) throw new Error('connection changed');
  };
  if (!units) return;
  while (Date.now() - lastMove < 1100) {
    check();
    await sleep(100);
  }
  check();
  const r = await api('/api/travel', {
    signal: run.controller.signal,
    method: 'POST',
    body: JSON.stringify(axis === 'pan' ? { dx: units } : { dy: units }),
  });
  check();
  if (!r.ok) throw new Error((await r.json()).error);
  const { ms, travelId, untracked } = await r.json();
  check();
  const end = Date.now() + ms;
  await sleep(500);
  check();
  let prev = await grabSmall(false, run.controller.signal, run.expires);
  check();
  while (Date.now() < end) {
    await sleep(150);
    check();
    const cur = await grabSmall(false, run.controller.signal, run.expires);
    check();
    if (lim.same(lim.diff(prev, cur), 1)) break;
    prev = cur;
  }
  lastMove = Date.now();
  api('/api/travel/done', {
    method: 'POST',
    body: JSON.stringify({ travelId }),
  }).catch(() => {});
  return untracked;
}
let findRun = null;
$('limitsSweep').checked = store.get('gm-limits-sweep', '1') === '1';
$('limitsSweep').onchange = () =>
  store.set('gm-limits-sweep', $('limitsSweep').checked ? '1' : '0');
// Dials' Cancel and the one on the Find preview stop the same run (Q1399).
// A canceled run's Sphere opening still loading is retired with it: its late
// arrival must not take focus from whatever the person turned to (Q1413).
function cancelFind() {
  const run = findRun;
  run?.controller.abort();
  if (run && sphereOpenRequest?.find === run && !sphereView?.isOpen) {
    sphereOpenRequest = null;
    sphereWanted = false;
  }
}
$('limitsStop').onclick = cancelFind;
$('limitsGo').onclick = async (event) => {
  if (!aimReady() || finding || stripping || sweeping) return;
  // The physical trip guard can finish before a survey's picture decodes.
  // Settle that survey too when Find takes over, including its pending reads
  // and the grid's in-progress cells, even if Find is subsequently stopped.
  stopSurvey();
  closeGrid();
  const request = bridgeRequest;
  // The ticket count this calibration vouches for is read from the bridge at
  // Start, not copied from this connection's last shared record: an idle tab's
  // copy can predate tickets issued before Find began (Q1501).
  let measuredThrough;
  // The bridge's count of dispatches without a ticket at this run's final
  // observation: its own last step, or Start's read if it never moved. A
  // peer's later goto or untracked step voids the measurement even after a
  // revision rebase; tracked moves stay with measuredThrough (Q1531).
  let measuredUntracked;
  const observe = (untracked) => {
    if (Number.isSafeInteger(untracked)) measuredUntracked = untracked;
  };
  const run = (findRun = {
    sphere: sph.createSphere(),
    controller: new AbortController(),
    expires: Date.now() + lim.CAP_MS,
    timedOut: false,
  });
  const sameBridge = () => connected && request === bridgeRequest;
  const current = () =>
    sameBridge() &&
    findRun === run &&
    !run.controller.signal.aborted &&
    Date.now() < run.expires;
  const owned = async (operation) => {
    if (!current()) throw new Error('connection changed');
    const result = await operation();
    if (!current()) throw new Error('connection changed');
    return result;
  };
  finding = true;
  liveLens = null;
  // Find owns the preview: an idle Strip scan panel closes and one still
  // loading is voided, so neither covers the preview's Cancel (Q1411).
  if (stripView?.isOpen) closeStrips();
  stripOpenRequest = null;
  sphereView?.setPreview(run.sphere);
  // watch the room come together
  openSphere(event.detail === 0, run).catch(() => {});
  holdStop();
  const scanOwner = scanTakesCamera(); // Find uses small snapshots
  const generation = scanGeneration;
  $('limitsGo').disabled = true;
  $('limitsStop').hidden = false;
  sphereView?.setFinding(true);
  $('limitsBar').hidden = false;
  $('limitsBar').value = 0;
  setStatus(glass.line('limitsStart'));
  let res = null;
  let problem;
  const bitmaps = new Set();
  let stopped;
  // Wake even when an operation ignores its signal. Late continuations still
  // have to pass current() before they can move, paint or update the controls.
  const gone = new Promise((_, reject) => {
    stopped = () => reject(new Error('stopped'));
    run.controller.signal.addEventListener('abort', stopped);
  });
  const timer = setTimeout(() => {
    run.timedOut = true;
    run.controller.abort();
  }, lim.CAP_MS);
  try {
    // A failed read vouches for nothing, so the bridge keeps any evicted
    // uncertainty until a later Find reads it.
    if (await Promise.race([refreshSharedAim(request, current), gone])) {
      measuredThrough = request.sharedAim?.issued;
      observe(request.sharedAim?.untracked);
    }
    if (!current()) throw new Error('stopped');
    const result = await Promise.race([
      lim.findLimits({
        grab: (keep = true) =>
          owned(async () => {
            const g = await grabSmall(keep, run.controller.signal, run.expires);
            if (g.bmp) {
              if (current()) bitmaps.add(g.bmp);
              else g.bmp.close();
            }
            return g;
          }),
        discard: (bmp) => {
          if (bitmaps.delete(bmp)) bmp.close();
        },
        frame: (frame, calibration) => {
          if (current()) runFrame(run, frame, calibration);
        },
        // Any step or trip this run issues may move the neck (Q1216).
        send: (axis, dir) =>
          owned(async () => {
            run.moved = true;
            observe(await sendStep(axis, dir, current, run.controller.signal));
          }),
        travel: async (axis, units) => {
          if (units && current()) run.moved = true;
          observe(await travelFind(axis, units, current, run));
        },
        cancelled: () => !current(),
        wait: sleep,
        line: (e) => glass.line(e),
        progress: (t, f) => {
          if (!current()) return;
          $('limitsInfo').textContent = t;
          $('limitsBar').value = f;
        },
      }),
      gone,
    ]);
    if (current()) {
      if (result?.lens) repaintRun(run.sphere, result);
      res = result;
    }
  } catch (e) {
    problem = e.message;
  } finally {
    clearTimeout(timer);
    run.controller.signal.removeEventListener('abort', stopped);
    for (const bmp of bitmaps) bmp.close();
    bitmaps.clear();
  }
  // A run that moved and did not finish leaves the pose unmeasured. Snapshot
  // and Download still work; thumbnails, the sphere, All shots and Sweep wait
  // for the next Find to measure it (Q1216).
  if (!res && run.moved) {
    invalidatePoseFrames(request);
    request.pose.findInterrupted = true;
    cachePose(request.pose);
  }
  if (findRun !== run) return;
  findRun = null;
  finding = false;
  scanReleasesCamera(request, scanOwner);
  liveLens = null;
  sphereView?.setPreview(null);
  run.sphere = null;
  $('limitsGo').disabled = !aimReady();
  $('limitsStop').hidden = true;
  sphereView?.setFinding(false);
  $('limitsBar').hidden = true;
  if (!sameBridge()) return;
  if (res) {
    limits = {
      panMin: res.pan.min,
      panMax: res.pan.max,
      tiltMin: res.tilt.min,
      tiltMax: res.tilt.max,
    };
    pan = tilt = 0;
    delete request.pose.findInterrupted;
    // A fresh measurement is worth sharing even if the bridge's copy could not be read.
    if (!request.pose.moves.length) request.aimUnknown = false;
    // The new origin supersedes the unmeasured displacements. Close their
    // tickets with the reset, without adding old steps to this measurement.
    for (const step of request.pose.stripSteps)
      if (step.ticket && matchesAim(step, request.sharedAim))
        request.pose.moves.push({ ...step, dx: 0, dy: 0 });
    // Steps another tab or device left unmeasured close the same way. The
    // reset drops any the bridge's open list has already pruned (Q1460).
    const open = request.pose.sharedAim?.openMoves ?? [];
    // After a receipt overflow the measurement supersedes all open nudges
    // present at Start, including one whose displacement no longer fits.
    const tickets = request.pose.receiptOverflow
      ? open.filter(
          (ticket) =>
            ticket <= measuredThrough &&
            !request.pose.moves.some((move) => move.ticket === ticket),
        )
      : sharedUnmeasured(request.pose);
    for (const ticket of tickets)
      if (open.includes(ticket))
        request.pose.moves.push({
          dx: 0,
          dy: 0,
          ticket,
          attempt: request.sharedAim?.openAttempts?.[ticket],
          boot: request.sharedAim?.boot,
        });
    request.pose.stripSteps = [];
    request.pose.reset = {
      receiptOverflow: request.pose.receiptOverflow,
      measuredThrough,
      untracked: measuredUntracked,
      id: crypto.getRandomValues(new Uint32Array(4)).join('-'),
      revision: request.sharedAim?.revision,
      writer: aimWriter,
    };
    request.blocked = {};
    request.strikes = { l: 0, r: 0, u: 0, d: 0 };
    if (res.lens) {
      lens = {
        fovH: res.lens.fovH,
        fovV: res.lens.fovV,
        tiltDegPerUnit: res.lens.tiltDegPerUnit,
      };
    }
    delete request.pose.provisionalWrite;
    delete request.pose.sphereCalibration;
    delete request.pose.pendingLens;
    showLimitsInfo();
    showPose(true, false);
    const saved = await saveAim(true, request);
    if (!sameBridge() || generation !== scanGeneration) return;
    if (request.shotAimStale) refreshShotAim(request);
    if (!saved)
      return setStatus(
        request.pose.findInterrupted
          ? 'Range measured, but another connection moved the camera before the save. Run Find limits again.'
          : 'Range measured, but the bridge did not confirm the save.',
        true,
      );
    // Success is announced only as far as the bridge confirmed recovery: a
    // ticket it could not account for keeps its warning (Q1501).
    if (stripUnmeasured(request.pose))
      return setStatus(
        'Range measured and saved, but a Strip scan step is still unmeasured. Run Find limits again.',
        true,
      );
    // The automatic stage refresh after Find may arrive after this save.
    // Keep its confirmation visible through the handoff to the next action.
    setStatus(
      `${glass.line('limitsDone')} Estimated range saved.`,
      false,
      findSavedStatus,
    );
    // Find limits only looks along a cross (one row, one column); fill the
    // rest of the sphere with a sweep unless switched off.
    if (res.lens && $('limitsSweep').checked) {
      await sleep(1500);
      if (sameBridge() && generation === scanGeneration) sweep();
    }
    return;
  }
  if (request.shotAimStale) refreshShotAim(request);
  const lost = run.moved
    ? ' Position unknown: Snapshot and Download still work, but shot pictures and the sphere wait until Find limits runs again.'
    : '';
  if (run.controller.signal.aborted && !run.timedOut) {
    setStatus(
      `${glass.line('limitsStop')} The neck could be anywhere; the estimate is unchanged.${lost}`,
    );
  } else {
    setStatus(
      (problem && !run.timedOut
        ? `Lost the angle. Mapping failed: ${problem}. The estimate is unchanged.`
        : 'Mapping gave up (a step or time cap, or it could not tell the ends). The estimate is unchanged.') +
        lost,
      true,
    );
  }
  if (run.moved) {
    atSlot = 0;
    renderKeys();
    showPoseLabel();
  }
  showLimitsInfo();
};
showLimitsInfo();

$('conn').addEventListener('submit', connect);
setConnectionState('disconnected');
if (store.get('token', '')) connect(undefined, true);
else {
  $('demo').hidden = false; // the demo strip already says it; no second status line
}

// The 3D extras load last, so the page works without them; any failure leaves the plain CSS look.
const loadScene = () =>
  import('./scene.js')
    .then((m) =>
      m.start({
        bg: $('bg'),
        model: $('model'),
        reduced,
        onPulse: (dir) => foley.whoosh(dir),
        // never over Glassmouth's voice, never under the live picture's first seconds
        canPulse: () => !(window.speechSynthesis && speechSynthesis.speaking),
      }),
    )
    .then((s) => {
      scene = s;
      showPose(true, false);
    })
    .catch(() => {
      $('bg').hidden = true;
    });
if ('requestIdleCallback' in window)
  requestIdleCallback(loadScene, { timeout: 3000 });
else setTimeout(loadScene, 1500);

// Jack out: drop the line without forgetting anything; Forget the ICE: remove
// the saved token from this browser (for shared computers or a wrong paste).
$('jackOut').onclick = () => {
  // Both abandonments end the overlay whatever it is showing: a Jack-in that
  // already failed or succeeded has let go of bridgeRequest, but its verdict
  // may still be playing (Q1265). No id: every overlay attempt belongs to a
  // Jack-in, and abandoning the line abandons the latest one, pending or not.
  // Jack out stays enabled while a Jack-in is still connecting (Q1264).
  net.cancel();
  setConnectionState('disconnected');
  setStatus('Jacked out. Line closed.');
};
$('forgetIce').onclick = () => {
  lastFrameGeneration++;
  lostAgeCapture = null;
  // forgetFrame removes the stored frame synchronously, which also frees room
  // for the shared Forget generation. Persist that before anything confirms:
  // a reload can drop the locked cleanup, but not this (Q1246).
  const forgotten = forgetFrame();
  advanceForgetGeneration();
  try {
    localStorage.removeItem('token');
  } catch {
    /* private window */
  }
  token = '';
  $('sayStatus').textContent = pendingSays.size
    ? 'Speech outcome unknown. Job tracking cleared.'
    : quietLine;
  pendingSays.clear();
  try {
    for (const key of Object.keys(sessionStorage))
      if (key.startsWith(sayReceiptPrefix)) sessionStorage.removeItem(key);
  } catch {
    /* private window */
  }
  sayOutcomes.clear();
  $('token').value = '';
  // A Jack-in waiting for status already owns a request (Q1237). Its
  // connection overlay goes with it, without a verdict (Q1248), and so does
  // a finished one's verdict, even after a 401 released the request (Q1265).
  // A pending one drops back from Connecting to Flatline (Q1264).
  net.cancel();
  if (bridgeRequest) setConnectionState('disconnected');
  // Jack out keeps the last picture on screen; Forget removes it, connected
  // or not, and voids any capture that could still show one (Q1230).
  displayGeneration++;
  clearDisplayedShot();
  // Confirm while the token is cleared. A new Jack-in can start while the
  // frame cleanup waits for another tab's lock (Q1238).
  setStatus('ICE forgotten. This browser no longer holds the token.');
  return forgotten;
};

// Last known frame: a small copy of the latest snapshot, kept only in this
// browser, shown in grayscale under a SIGNAL LOST bar when the deck opens
// flatlined. Forget the ICE removes it too.

let lastFrameWritten = 0; // capture stamp of the newest frame stored
// Web Locks serialize allocation and commits across tabs sharing this origin.
// The durable counter also invalidates captures when Forget removes the image.
const frameLock = 'ghostjack-last-frame';
const frameOrderKey = 'ghostjack-last-frame-order';
// Every tab's Forget writes a new generation here synchronously, outside the
// lock. Captures carry the generation they were issued under; a commit or a
// stored frame from an older generation is never kept or shown (Q1246).
// Hoisted: the start-up FLATLINE screen reads it before this line runs.
function forgetGeneration() {
  try {
    return localStorage.getItem('ghostjack-forget-generation') || '';
  } catch {
    return null;
  }
}
// True when the camera picture on stage belongs to an older Forget generation
// than the one in storage. Read from storage, not an event, so a late event
// cannot clear a picture taken or restored under the newer one (Q1357).
function displayedCameraForgotten() {
  return (
    displayedCamera?.forget !== undefined &&
    forgetGeneration() !== displayedCamera.forget
  );
}
// Another tab's Forget removes the offline picture on stage, whether a
// restore here decoded it (Q1357) or Jack out kept a capture there (Q1365).
// A connected tab keeps showing its camera's own output.
addEventListener('storage', (e) => {
  if (e.key !== 'ghostjack-forget-generation' && e.key !== null) return;
  if (connected || !displayedCameraForgotten()) return;
  lastFrameRestore++;
  lostAgeCapture = null;
  clearDisplayedShot();
});
function advanceForgetGeneration() {
  // Unique rather than counted: two tabs forgetting at once must not agree
  // on a value a capture between them already read.
  const next = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  try {
    localStorage.setItem('ghostjack-forget-generation', next);
  } catch {
    /* private window: nothing is remembered either */
  }
}
async function reserveFrameOrder() {
  if (!navigator.locks) return null;
  const forget = forgetGeneration();
  if (forget === null) return null;
  try {
    return await navigator.locks.request(frameLock, () => {
      if (forget !== forgetGeneration()) return null;
      const next = Number(localStorage.getItem(frameOrderKey) || 0) + 1;
      localStorage.setItem(frameOrderKey, String(next));
      return { order: next, forget };
    });
  } catch {
    return null;
  }
}
function forgetFrame() {
  try {
    localStorage.removeItem('lastFrame');
  } catch {
    /* private window */
  }
  if (!navigator.locks) return Promise.resolve();
  return navigator.locks
    .request(frameLock, () => {
      const next = Number(localStorage.getItem(frameOrderKey) || 0) + 1;
      localStorage.setItem(frameOrderKey, String(next));
      localStorage.removeItem('lastFrame');
    })
    .catch(() => {});
}
// A frame is stored only while its bridge request is still current (a switch
// or reconnect supersedes it) and no newer snapshot has already stored one
// (Q753).
async function rememberFrame(
  blob,
  scanAt,
  request,
  frameOrderPromise,
  order,
  frame,
) {
  const generation = lastFrameGeneration;
  const reserved = await frameOrderPromise;
  if (reserved === null) return;
  const { order: frameOrder, forget } = reserved;
  try {
    const data = await thumbOf(blob, 640);
    if (
      generation !== lastFrameGeneration ||
      scanAt !== scanGeneration ||
      request !== bridgeRequest ||
      order < lastFrameWritten
    )
      return;
    await navigator.locks.request(frameLock, () => {
      if (
        frameOrder !== Number(localStorage.getItem(frameOrderKey)) ||
        forget !== forgetGeneration() ||
        generation !== lastFrameGeneration ||
        scanAt !== scanGeneration ||
        request !== bridgeRequest ||
        order < lastFrameWritten
      )
        return;
      localStorage.setItem(
        'lastFrame',
        JSON.stringify({ ...frame, data, forget }),
      );
      lastFrameWritten = order;
    });
  } catch {
    /* Keep the previous frame if encoding or storage fails. */
  }
}
// A frame stored under an older Forget generation stays hidden, even if a
// commit slipped past a Forget whose locked cleanup a reload cancelled
// (Q1246). Frames from before generations existed count as never forgotten.
function lastFrame() {
  try {
    const frame = JSON.parse(localStorage.getItem('lastFrame') || 'null');
    if (!frame || (frame.forget ?? '') !== forgetGeneration()) return null;
    return frame;
  } catch {
    return null;
  }
}
function ago(ms) {
  const m = Math.round(ms / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
}
function showLastFrame() {
  if (connected) return;
  const snap = $('snap');
  // Another tab forgot while this one was connected: the kept capture goes
  // with the record it was written to, and any newer record may show (Q1365).
  if (!snap.hidden && displayedCameraForgotten()) {
    lostAgeCapture = null;
    clearDisplayedShot();
  }
  if (snap.hidden) {
    restoreLastFrame();
    return;
  }
  labelShownFrame();
}
function labelShownFrame() {
  // Tape pictures keep their own accessible name and have no camera-loss caption.
  if (displayedCamera) labelLastFrame('SIGNAL LOST', offlineFrameAlt);
  else $('lastBar').hidden = true;
}
// A stored picture replaces the no-picture placeholder only once it decodes:
// a damaged record keeps the placeholder instead of a broken image under a
// LAST KNOWN FRAME caption (Q1341). A decode that finishes after a newer
// picture, a new connection, another restore or a Forget is dropped.
// Another tab can replace the record while it decodes, so the record is read
// again at the end: the same picture takes that record's time, and a
// different one starts a restore of the latest record instead (Q1345).
async function restoreLastFrame() {
  const frame = lastFrame();
  if (typeof frame?.data !== 'string' || !frame.data) return;
  const attempt = ++lastFrameRestore;
  const display = displayGeneration;
  const forgotten = lastFrameGeneration;
  const probe = new Image();
  probe.src = frame.data;
  const decoded = await probe.decode().then(
    () => probe.naturalWidth > 0 && probe.naturalHeight > 0,
    () => false,
  );
  const snap = $('snap');
  if (
    attempt !== lastFrameRestore ||
    display !== displayGeneration ||
    forgotten !== lastFrameGeneration ||
    connected ||
    !snap.hidden
  )
    return;
  const current = lastFrame();
  if (current?.data !== frame.data) {
    restoreLastFrame();
    return;
  }
  if (!decoded) return;
  snap.src = current.data;
  snap.hidden = false;
  // Every restored picture is camera output and gets the offline label,
  // whatever its stored time; showLastAge vets the time itself (Q1337).
  // Without a usable ID, match the bytes and time within one Forget generation.
  setDisplayedCamera({
    at: current.at,
    ...(typeof current.id === 'string' && current.id.length
      ? { id: current.id }
      : { data: current.data }),
    forget: current.forget ?? '',
  });
  $('placeholder').setAttribute('hidden', '');
  labelShownFrame();
}

// Stills (bank-camera mode): one quiet snapshot every N seconds while not live.
// Each still waits for the previous one, so slow cameras never pile up
// requests. Going live pauses it; jacking out stops it.
let stillsCount = 0;
function stillsTick(request) {
  if (!request || request !== connected) return;
  clearTimeout(stillsTimer);
  const every = Number($('stills').value) * 1000;
  if (!every) return;
  if (liveOn) {
    stillsTimer = setTimeout(stillsTick, 1000, request);
    return;
  }
  const started = Date.now();
  snapshot(true).then((result) => {
    if (request !== connected) return;
    if (result?.current && result.captured) {
      stillsCount++;
      setStatus(
        `Stills every ${$('stills').selectedOptions[0].text}. Frame ${stillsCount}.`,
      );
    }
    stillsTimer = setTimeout(
      stillsTick,
      Math.max(250, every - (Date.now() - started)),
      request,
    );
  });
}
$('stills').onchange = () => {
  stillsCount = 0;
  store.set('stills', $('stills').value);
  if ($('stills').value === '0') {
    clearTimeout(stillsTimer);
    setStatus('Stills off.');
  } else stillsTick(connected);
};
$('stills').value = store.get('stills', '0');
