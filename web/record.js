// Bridge captures are MP4s. When scoped recording is unavailable, a playing
// live view can supply a WebM via MediaRecorder. Both paths save to the Tape.
import * as tape from './tape.js';

const CAP_FALLBACK = 600; // seconds, same as the bridge's default
const DOWNLOAD_ATTEMPTS = 3;
// Bound both inactivity and the entire fetch/body read. Progress can extend
// the idle timer, but a trickling response must eventually release REC too.
const DOWNLOAD_IDLE_MS = 30000;
const DOWNLOAD_MAX_MS = 5 * 60 * 1000;

// Only the owning tab journals its handles. A connection that is still
// finishing a Stop shares the same entries and locks with its successor.
const sessions = new Map();
function clipJournal(address) {
  if (sessions.has(address)) return sessions.get(address);
  const key = 'gm-record:' + address;
  const clips = new Set();
  try {
    const saved = JSON.parse(sessionStorage.getItem(key)) || [];
    for (const entry of saved) {
      const { id, attempt, finish, ready, capped, downloadName, deferred } =
        entry;
      const recovery =
        entry.recovery || (entry.retryRequired ? 'retry' : undefined);
      if (typeof id === 'string' && /^[0-9a-f]{12}$/.test(id))
        clips.add({
          id,
          finish,
          ready,
          capped,
          recovery,
          downloadName,
          deferred,
        });
      else if (typeof attempt === 'string' && /^[\w-]{1,64}$/.test(attempt))
        clips.add({ attempt, finish });
    }
  } catch {
    /* storage is optional */
  }
  function persist() {
    if (!address) return;
    try {
      if (clips.size)
        sessionStorage.setItem(
          key,
          JSON.stringify(
            [...clips],
            [
              'id',
              'attempt',
              'finish',
              'ready',
              'capped',
              'recovery',
              'downloadName',
              'deferred',
            ],
          ),
        );
      else sessionStorage.removeItem(key);
    } catch {
      /* keep the in-memory handles */
    }
  }
  const journal = { clips, persist };
  if (address) sessions.set(address, journal);
  return journal;
}

export function createRecorder({ address, api, video, isLive, on }) {
  const { clips, persist } = clipJournal(address);
  let cur = null,
    detached = false,
    starting = false;
  const needsRetrieval = (c) =>
    !c.deferred && (c.ready || c.awaitRetrieve || c.recovery);
  function updateControls() {
    const pending = [...clips].filter((c) => !c.busy && cur !== c);
    const retry = pending.find((c) => c.recovery === 'retry' && !c.deferred);
    const defer = pending.find(
      (c) => !c.deferred && (c.recovery || c.downloadName),
    );
    const confirm = pending.find((c) => c.downloadName);
    on.controls?.({
      retrieve: pending.length > 0,
      busy: !cur && (starting || [...clips].some((clip) => clip.busy)),
      retry:
        retry && (() => restore({ manual: true, only: retry, attempts: 1 })),
      defer:
        defer &&
        (() => {
          defer.deferred = true;
          persist();
          updateControls();
        }),
      confirmation: confirm && {
        name: confirm.downloadName,
        remove: () => removeConfirmed(confirm),
      },
    });
  }

  function activate(c) {
    cur = c;
    c.timer = setInterval(() => {
      const seconds = Math.floor((Date.now() - c.t0) / 1000);
      on.tick(seconds);
      if (c.mode === 'browser' && seconds >= c.max) void stop(true);
    }, 1000);
    on.start(c.mode);
    on.tick(Math.floor((Date.now() - c.t0) / 1000));
  }
  function deactivate(c) {
    if (cur !== c) return;
    clearInterval(c.timer);
    cur = null;
  }
  function forget(c) {
    clips.delete(c);
    persist();
  }
  async function save(blob, ext, capped) {
    if (!blob.size) throw new Error('the clip is empty');
    const name = tape.stamp(ext);
    let kept = true;
    try {
      await tape.add({ kind: 'video', blob, name });
    } catch {
      kept = false;
      tape.download(blob, name);
    }
    return { capped, kept, name, size: blob.size };
  }

  async function checked(r, c) {
    if (r.ok) return r;
    if (r.status === 404 || r.status === 410) forget(c); // expired, failed, or already collected
    throw Object.assign(
      new Error((await r.json().catch(() => ({}))).error || r.status),
      { retryable: r.status >= 500 || [408, 429].includes(r.status) },
    );
  }
  const post = (path, body) =>
    api('/api/record/' + path, {
      method: 'POST',
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
  async function download(c, capped) {
    const path = '/api/record/' + c.id;
    const controller = new AbortController();
    let r, blob, reader, timer, expire;
    const expired = new Promise((_, reject) => (expire = reject));
    const fail = (message) => {
      const e = Object.assign(new Error(message), { retryable: true });
      controller.abort(e);
      expire(e);
    };
    const deadline = setTimeout(
      () => fail('the download exceeded its deadline'),
      DOWNLOAD_MAX_MS,
    );
    // Race every step even when a synthetic or interrupted fetch ignores
    // abort. Only the inactivity timer restarts on each body chunk.
    const idle = (step) => {
      clearTimeout(timer);
      timer = setTimeout(() => fail('the download stalled'), DOWNLOAD_IDLE_MS);
      return Promise.race([step, expired]);
    };
    try {
      r = await idle(
        (async () =>
          checked(await api(path, { signal: controller.signal }), c))(),
      );
      const chunks = [];
      reader = r.body?.getReader();
      while (reader) {
        const { done, value } = await idle(reader.read());
        if (done) break;
        chunks.push(value);
      }
      blob = new Blob(chunks, {
        type: r.headers.get('Content-Type') || 'video/mp4',
      });
    } catch (e) {
      controller.abort(e);
      reader?.cancel().catch(() => {});
      e.retryable ??= true; // network or interrupted response body
      throw e;
    } finally {
      clearTimeout(timer);
      clearTimeout(deadline);
    }
    const result = await save(
      blob,
      'mp4',
      capped || r.headers.get('X-Recording-Capped') === 'true',
    );
    if (result.kept) {
      forget(c);
      api(path, { method: 'DELETE' }).catch(() => {});
    } else {
      // Clicking a download link gives us no completion or cancellation signal.
      c.downloadName = result.name;
      delete c.recovery;
      persist();
    }
    return { ...result, bridge: true };
  }
  async function removeConfirmed(c) {
    if (detached || !clips.has(c) || c.busy || !c.downloadName) return;
    c.busy = true;
    updateControls();
    try {
      await checked(
        await api('/api/record/' + c.id, {
          method: 'DELETE',
          signal: AbortSignal.timeout(15000),
        }),
        c,
      );
      forget(c);
      return true;
    } finally {
      c.busy = false;
      updateControls();
    }
  }
  async function collect(
    c,
    stopFirst,
    capped = false,
    attempts = DOWNLOAD_ATTEMPTS,
  ) {
    deactivate(c);
    if (stopFirst) {
      c.finish = true;
      persist();
      const r = await checked(await post(c.id + '/stop'), c);
      const state = await r.json();
      if (state.status === 'failed') {
        forget(c);
        throw new Error(state.error || 'the recording failed');
      }
      capped ||= state.capped;
    }
    // A completed clip is distinct from an active capture. Keep its ID and
    // metadata until saved, including across exhausted retries and reloads.
    c.ready = true;
    c.capped ||= capped;
    persist();
    for (let attempt = 1; ; attempt++) {
      try {
        const result = await download(c, c.capped);
        on.end(result);
        return result;
      } catch (e) {
        if (!e.retryable || attempt >= attempts) {
          // Keep the journal entry for reload recovery and explicit Retrieve,
          // but do not let status polling restart the exhausted retry loop.
          if (clips.has(c)) {
            c.recovery = e.retryable ? 'retry' : 'manual';
            persist();
          }
          throw e;
        }
        await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
      }
    }
  }

  async function reconcileStart(c) {
    const r = await post('reconcile', { attempt: c.attempt });
    // Bridges without start receipts cannot attribute a lost reply to a tab.
    if (r.status === 404) return null;
    if (!r.ok) throw new Error('could not check recording start');
    const { clip } = await r.json();
    if (clip !== null && !/^[0-9a-f]{12}$/.test(clip?.id))
      throw new Error('invalid recording receipt');
    return clip;
  }
  async function follow(c, state) {
    if (c.attempt) {
      c.id = state.id;
      delete c.attempt;
      persist();
    }
    if ((state.status ?? 'recording') === 'recording') {
      // A fallback may already be recording while a lost ack is resolved.
      if (c.finish || detached || (cur && cur !== c)) return collect(c, true);
      if (!cur) {
        c.mode = 'bridge';
        c.t0 = Date.now() - (state.seconds || 0) * 1000;
        activate(c);
      }
    } else await collect(c, false, state.capped);
  }
  async function restore({
    reconnect = false,
    manual = false,
    only,
    attempts,
  } = {}) {
    if (detached) return;
    for (const c of only ? [only] : [...clips]) {
      if (
        c.busy ||
        detached ||
        !clips.has(c) ||
        (manual && c === cur) ||
        (!manual && (c.recovery || c.downloadName || c.deferred))
      )
        continue;
      c.busy = true;
      updateControls();
      try {
        if (c.ready) {
          await collect(c, false, c.capped, attempts);
        } else if (c.attempt) {
          const state = await reconcileStart(c);
          if (state) await follow(c, state);
          else forget(c);
        } else {
          const r = await api('/api/record', {
            signal: AbortSignal.timeout(8000),
          });
          if (!r.ok) continue;
          const state = await r.json();
          if (detached || !Object.hasOwn(state, 'recording')) continue;
          if (state.recording?.id === c.id) {
            if (cur !== c) await follow(c, state.recording);
          } else {
            // An idle bridge on reload can offer the completed file. If a
            // replacement appears, collect immediately before it ages out.
            if (reconnect && !state.recording && !c.finish)
              c.awaitRetrieve = true;
            if (manual || !c.awaitRetrieve || state.recording)
              await collect(c, false);
          }
        }
      } catch (e) {
        if (!detached && (manual || !cur))
          on.error(`the recording did not come through (${e.message})`);
      } finally {
        c.busy = false;
        if (c.stopRequested && cur === c) {
          delete c.stopRequested;
          void stop();
        }
        updateControls();
      }
    }
    // A successor can inherit a busy or exhausted journal entry from a
    // detached connection without taking any work in this pass.
    updateControls();
  }
  function startFallback() {
    if (!isLive() || !video.captureStream || !window.MediaRecorder)
      throw new Error(
        'the bridge cannot record; go live first to record in the browser',
      );
    const mime = [
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp8,opus',
      'video/webm',
    ].find((m) => MediaRecorder.isTypeSupported(m));
    const rec = new MediaRecorder(
      video.captureStream(),
      mime ? { mimeType: mime } : {},
    );
    const chunks = [];
    const browser = {
      mode: 'browser',
      t0: Date.now(),
      rec,
      max: CAP_FALLBACK,
    };
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    browser.done = new Promise((resolve) => {
      rec.addEventListener(
        'stop',
        async () => {
          deactivate(browser);
          try {
            const blob = new Blob(chunks, {
              type: rec.mimeType || 'video/webm',
            });
            on.end(await save(blob, 'webm', browser.capped));
          } catch (e) {
            on.error(`the recording did not come through (${e.message})`);
          } finally {
            updateControls();
            resolve();
          }
        },
        { once: true },
      );
    });
    rec.start(1000);
    activate(browser);
  }

  async function requestStart(c) {
    try {
      // Older bridges cannot dispatch this route; never start a legacy
      // capture whose stop endpoint cannot guarantee clip ownership.
      const r = await post('scoped/start', { attempt: c.attempt });
      if (!r.ok) {
        forget(c);
        if (r.status === 409)
          throw new Error('the camera is already recording');
        return null;
      }
      const state = await r.json();
      if (!/^[0-9a-f]{12}$/.test(state?.id))
        throw new TypeError('invalid recording acknowledgement');
      return state;
    } catch (e) {
      // Fetch or body delivery can fail after the bridge has accepted.
      if (!(
        e.cause instanceof TypeError ||
        e instanceof TypeError ||
        e instanceof SyntaxError ||
        e.name === 'TimeoutError'
      ))
        throw e;
      try {
        const state = await reconcileStart(c);
        if (!state) forget(c);
        return state;
      } catch {
        // Finish any accepted MP4 when contact returns. The user may have
        // already stopped a fallback WebM or reloaded the page by then.
        c.finish = true;
        persist();
        return null;
      }
    }
  }
  async function start() {
    if (cur || starting || detached || [...clips].some((c) => c.busy)) return;
    // REC on a completed, uncollected clip is an explicit retry. Starting a
    // replacement could otherwise age the original out of bridge retention.
    const pending = [...clips].find(needsRetrieval);
    if (pending) return restore({ manual: true, only: pending });
    starting = true;
    const attempt = crypto.getRandomValues(new Uint32Array(4)).join('-');
    const c = { attempt, busy: true };
    clips.add(c);
    persist();
    updateControls();
    try {
      const state = await requestStart(c);
      if (state) await follow(c, state);
      else if (!detached) startFallback();
    } catch (e) {
      on.error(e.message);
    } finally {
      starting = false;
      c.busy = false;
      updateControls();
    }
  }
  async function stop(capped = false) {
    const c = cur;
    if (!c) return;
    // An in-flight status read must not swallow a click on Stop.
    if (c.busy) {
      c.stopRequested = true;
      return;
    }
    c.busy = true;
    deactivate(c);
    updateControls();
    try {
      if (c.mode === 'bridge') await collect(c, true, capped);
      else {
        if (c.rec.state !== 'inactive') {
          c.capped = capped;
          c.rec.stop();
        }
        await c.done;
      }
    } catch (e) {
      on.error(`the recording did not come through (${e.message})`);
    } finally {
      c.busy = false;
      updateControls();
    }
  }

  const poll = setInterval(restore, 3000);
  return {
    get active() {
      return !!cur;
    },
    start,
    stop,
    restore,
    detach() {
      detached = true;
      clearInterval(poll);
      void stop();
    },
  };
}
