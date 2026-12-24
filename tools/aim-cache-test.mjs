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
    addEventListener: (_, handler) => {
      deliver = handler;
    },
  };
  const cache = runInNewContext(
    section('const knownUnmeasured', 'const controls') +
      section('const bridgePoses', 'function invalidatePoseFrames') +
      section('function movementOrigin', 'function reconcileAim') +
      '\nbridgePoses.set(state.key, state); ({writeCachedPose, otherTabMoves});',
    scope,
  );
  return {
    write: () => cache.writeCachedPose(state),
    receive: () => deliver({ key, newValue: store.get(key) }),
    merge: cache.otherTabMoves,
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
