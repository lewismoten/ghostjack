// Exercise the production cache serializer and storage listener without browser
// scheduling. Each VM owns a tab's memory; only the stored string is shared.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const app = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
function section(from, to) {
  const start = app.indexOf(from);
  const end = app.indexOf(to, start);
  assert.ok(start >= 0 && end > start);
  return app.slice(start, end);
}

test('Q1545 re-center keeps the ticket boundary of its own shared read', () => {
  const button = {};
  const request = { pose: {}, sharedAim: { revision: 3, issued: 7 } };
  runInNewContext(
    section("$('recenter').onclick =", 'showPose(true, false);'),
    {
      $: () => button,
      bridgeRequest: { ready: true },
      moveReplyPending: () => false,
      limits: null,
      connected: true,
      pan: 10,
      tilt: 0,
      poseRequest: request,
      crypto,
      aimWriter: 'test-writer',
      showPose() {},
    },
  );
  button.onclick();
  request.sharedAim.issued = 8;
  assert.equal(request.pose.reset.measuredThrough, 7);
  assert.equal(request.pose.reset.revision, 3);
  // With no shared read a later revision rebase must cover zero tickets.
  delete request.sharedAim;
  button.onclick();
  assert.equal(request.pose.reset.measuredThrough, 0);
});

function tab(store, boot, ticket) {
  const key = 'gm-aim:fixture';
  const state = {
    key,
    pan: 10,
    tilt: 0,
    trusted: true,
    moves: [{ ticket, dx: 10, dy: 0, attempt: boot, boot }],
    pendingMoves: new Set(),
    stripSteps: [],
    sharedAim: {
      boot,
      revision: 3,
      issued: 2,
      openMoves: [ticket],
      unmeasured: [],
    },
  };
  let deliver;
  const scope = {
    store,
    state,
    crypto,
    bridgeRequest: null,
    poseRequest: null,
    limits: null,
    lens: null,
    withBrowserWriteLock: (_, write) => Promise.resolve(write()),
    shiftRangeToFit() {},
    addEventListener: (_, handler) => {
      deliver = handler;
    },
  };
  const cache = runInNewContext(
    section('const knownUnmeasured', 'const controls') +
      section('const bridgePoses', 'function invalidatePoseFrames') +
      section('function movementOrigin', 'function reconcileAim') +
      section('function reconcileAim', 'const legacyAimFields') +
      '\nbridgePoses.set(state.key, state); ({writeCachedPose, otherTabMoves, reconcileAim});',
    scope,
  );
  return {
    write: () => cache.writeCachedPose(state),
    receive: () => deliver({ key, newValue: store.get(key) }),
    merge: cache.otherTabMoves,
    // readBoot (Q1551) keeps its default: the run the record described.
    reconcile: (shared, fresh) =>
      cache.reconcileAim({ pose: state }, shared, undefined, fresh),
    state,
  };
}
test('Q1543 different boots converge within eight storage events', () => {
  const store = new Map();
  const tabs = [tab(store, 'retired', 2), tab(store, 'current', 1)];
  tabs[1].write();
  const initial = store.get('gm-aim:fixture');
  let previous = initial;
  const changes = [];
  for (let i = 0; i < 8; i++) {
    tabs[i % 2].receive();
    const next = store.get('gm-aim:fixture');
    if (next === previous) break;
    changes.push(JSON.parse(next).moves?.map((m) => m.ticket));
    previous = next;
  }
  assert.deepEqual(
    changes,
    [],
    'a retired boot must leave the current receipt intact',
  );
  assert.equal(store.get('gm-aim:fixture'), initial);
});
test('Q1542 merging 4096 duplicate receipts reads local identities linearly', (t) => {
  const { merge } = tab(new Map(), 'current', 1);
  let reads = 0;
  const moves = Array.from({ length: 4096 }, (_, i) => ({
    ticket: i + 1,
    dx: 10,
    dy: 0,
  }));
  const local = moves.map(({ ticket }) => ({
    get ticket() {
      reads++;
      return ticket;
    },
  }));
  assert.equal(merge({ moves: local }, { moves }).length, 0);
  t.diagnostic(
    `Read ${reads} local ticket identities for ${moves.length} stored receipts.`,
  );
  assert.ok(reads <= 2 * moves.length, `read ${reads} local ticket identities`);
});

test('Q1540 an overwritten open receipt is repaired; only a proven closure retires it', () => {
  const store = new Map();
  const sender = tab(store, 'current', 2);
  sender.write();
  const { key } = sender.state;
  const original = JSON.parse(store.get(key));
  const dropped = { ...original, pan: 0 };
  delete dropped.moves;
  store.set(key, JSON.stringify(dropped));
  sender.receive();
  assert.deepEqual(JSON.parse(store.get(key)).moves, original.moves);

  // A later observation covers ticket 2, but not the accepted ticket 3.
  sender.state.moves.push({
    dx: 4,
    dy: -2,
    ticket: 3,
    attempt: 'later',
    boot: 'current',
  });
  store.set(
    key,
    JSON.stringify({
      ...dropped,
      warningRevision: 4,
      warningOpenMoves: [],
      pan: 40,
      tilt: 5,
    }),
  );
  sender.receive();
  const merged = JSON.parse(store.get(key));
  assert.deepEqual(
    [merged.pan, merged.tilt, merged.moves.map((m) => m.ticket)],
    [44, 3, [3]],
  );
});
test('Q1541 counterless coordinates do not authorize a repair from a different boot or without an observation', () => {
  const store = new Map();
  const observer = tab(store, 'retired', 2);
  const { key } = observer.state;
  observer.state.moves = [];
  const check = (record) => {
    const before = JSON.stringify({
      pan: 0,
      tilt: 0,
      trusted: true,
      ...record,
    });
    store.set(key, before);
    observer.receive();
    assert.equal(store.get(key), before);
  };
  check({ warningBoot: 'current' });
  delete observer.state.sharedAim;
  check({});
});

test('Q1553 dispatch generation preserves unknown pose at equal revision and ticket counters', () => {
  const store = new Map();
  const stale = tab(store, 'current', 1);
  const observer = tab(store, 'current', 1);
  stale.state.sharedAim.motion = 0;
  observer.state.sharedAim.motion = 1;
  observer.state.sharedAim.poseUnknown = true;
  observer.write();
  stale.write();
  const { key } = stale.state;
  const unknown = JSON.parse(store.get(key));
  assert.deepEqual(unknown.poseObservation, {
    boot: 'current',
    motion: 1,
    revision: 3,
    unknown: true,
  });
  stale.state.sharedAim.motion = 1;
  stale.write();
  assert.equal(JSON.parse(store.get(key)).poseObservation.unknown, true);
  // A peer that read recovery also leaves evidence for the older observer.
  stale.state.sharedAim = {
    ...stale.state.sharedAim,
    motion: 1,
    revision: 4,
  };
  stale.write();
  observer.write();
  assert.deepEqual(JSON.parse(store.get(key)).poseObservation, {
    boot: 'current',
    motion: 1,
    revision: 4,
    unknown: false,
  });
});

test('Q1553 a storage listener repairs a dropped observation without reviving recovered uncertainty', () => {
  const store = new Map();
  const observer = tab(store, 'current', 1);
  Object.assign(observer.state.sharedAim, { motion: 1, poseUnknown: true });
  observer.write();
  const { key } = observer.state;
  const unknown = JSON.parse(store.get(key));
  const dropped = { ...unknown };
  delete dropped.poseObservation;
  store.set(key, JSON.stringify(dropped));
  observer.receive();
  assert.deepEqual(
    JSON.parse(store.get(key)).poseObservation,
    unknown.poseObservation,
  );
  const recovered = {
    ...unknown,
    warningRevision: 4,
    poseObservation: {
      ...unknown.poseObservation,
      revision: 4,
      unknown: false,
    },
  };
  store.set(key, JSON.stringify(recovered));
  observer.receive();
  assert.equal(store.get(key), JSON.stringify(recovered));
  observer.write();
  assert.equal(JSON.parse(store.get(key)).poseObservation.unknown, false);
});

test('Q1553 an old run cannot revive unknown pose after a fresh run confirms recovery', () => {
  const store = new Map();
  const stale = tab(store, 'retired', 1);
  Object.assign(stale.state.sharedAim, { motion: 100, poseUnknown: true });
  stale.write();
  const current = tab(store, 'current', 1);
  Object.assign(current.state.sharedAim, { motion: 0 });
  // A fresh read always carries the run the record described when it was
  // sent (Q1551); here that is the retired run the stale tab published.
  current.state.aimFresh = true;
  current.state.aimReadBoot = 'retired';
  current.write();
  stale.write();
  assert.deepEqual(JSON.parse(store.get(stale.state.key)).poseObservation, {
    boot: 'current',
    motion: 0,
    revision: 3,
    unknown: false,
  });
});

test('Q1552 trip polls reject repeated retired replies and can adopt another fresh run', async () => {
  const state = { key: 'fixture' };
  const request = {
    pose: state,
    sharedAim: { boot: 'old' },
    snapshotController: {},
  };
  // The peer has already overtaken the local trip before its first poll.
  let boot = 'peer';
  const timers = [];
  const reconciled = [];
  const replies = [
    () => {
      boot = 'peer';
      return { boot: 'old', trip: { remainingMs: 250 } };
    },
    () => ({ boot: 'old' }),
    () => ({ boot: 'newest' }),
  ];
  const scope = {
    request,
    AbortController,
    bridgeRequest: request,
    pan: 0,
    tilt: 0,
    aim: null,
    scene: null,
    readCachedAim: () => ({ warningBoot: boot }),
    setTimeout: (fn) => timers.push(fn),
    clearTimeout() {},
    bridgeJson: async () => replies.shift()(),
    reconcileAim: (_, shared) => reconciled.push(shared.boot),
    showPose() {},
    updateAimControls() {},
  };
  runInNewContext(
    section('const cachedBoot', '// Resolve the warning fields') +
      section('function resumeTrip', '// A travel move:') +
      '\nresumeTrip(request, { remainingMs: 250 });',
    scope,
  );
  const trip = request.trip;
  await timers.shift()();
  assert.equal(request.trip, trip);
  await timers.shift()();
  assert.equal(request.trip, trip);
  assert.deepEqual(reconciled, []);
  // A further restart may be seen here before any peer has cached its boot.
  // Remember retired runs rather than permanently pinning the peer's run.
  await timers.shift()();
  assert.equal(request.trip, undefined);
  assert.deepEqual(reconciled, ['newest']);
  await trip.finished;
});

test('Q1553 observation repair preserves peer coordinates and unrelated cache fields', () => {
  const store = new Map();
  const observer = tab(store, 'current', 1);
  Object.assign(observer.state.sharedAim, { motion: 1, poseUnknown: true });
  observer.write();
  const { key } = observer.state;
  const original = JSON.parse(store.get(key));
  const peer = {
    ...original,
    pan: 40,
    warningRevision: 4,
    limits: { panMin: -100, panMax: 100, tiltMin: -20, tiltMax: 20 },
  };
  delete peer.poseObservation;
  delete peer.base;
  store.set(key, JSON.stringify(peer));
  observer.receive();
  assert.deepEqual(JSON.parse(store.get(key)), {
    ...peer,
    poseObservation: original.poseObservation,
  });
});

test('Q1553 a retired conflict cannot clear the current warning before rendering', () => {
  const store = new Map();
  const observer = tab(store, 'current', 1);
  Object.assign(observer.state.sharedAim, { motion: 1, poseUnknown: true });
  observer.write();
  observer.reconcile(
    {
      boot: 'retired',
      revision: 99,
      issued: 0,
      motion: 100,
      openMoves: [],
      unmeasured: [],
      pan: 10,
      tilt: 0,
    },
    false,
  );
  assert.equal(observer.state.aimFresh, false);
  assert.deepEqual(JSON.parse(JSON.stringify(observer.state.poseObservation)), {
    boot: 'current',
    motion: 1,
    revision: 3,
    unknown: true,
  });
});

test('Q1553 a counted bridge without motion can confirm unknown pose and later recovery', () => {
  const store = new Map();
  const observer = tab(store, 'current', 1);
  observer.state.sharedAim.poseUnknown = true;
  observer.write();
  const { key } = observer.state;
  assert.deepEqual(JSON.parse(store.get(key)).poseObservation, {
    boot: 'current',
    motion: -1,
    revision: 3,
    unknown: true,
  });
  delete observer.state.sharedAim.poseUnknown;
  observer.state.sharedAim.revision++;
  observer.write();
  assert.deepEqual(JSON.parse(store.get(key)).poseObservation, {
    boot: 'current',
    motion: -1,
    revision: 4,
    unknown: false,
  });
});
