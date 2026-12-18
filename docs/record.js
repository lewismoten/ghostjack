// Recording from the page. Preferred: the bridge records an MP4 (ffmpeg copies the camera's H.264 and
// AAC, capped in length), and the page fetches it with fetch() (Authorization header, so it works from a
// public page like the live view) and keeps it in the Tape. Fallback, when the bridge cannot record
// (an older bridge, or the camera is busy) and the live view is playing: MediaRecorder on the <video>
// captureStream() makes a WebM. Either way one recording at a time and a length cap.
import * as tape from './tape.js';

const CAP_FALLBACK = 600; // seconds, same as the bridge's default

// Only the owning tab journals its handles. A connection that is still
// finishing a Stop shares the same entries and locks with its successor.
const sessions = new Map();
function clipJournal(address) {
  if (sessions.has(address)) return sessions.get(address);
  const key = 'gm-record:' + address;
  const clips = new Set();
  try {
    const saved = JSON.parse(sessionStorage.getItem(key)) || [];
    for (const { id, attempt, finish } of saved) {
      if (typeof id === 'string' && /^[0-9a-f]{12}$/.test(id))
        clips.add({ id, finish });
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
          JSON.stringify([...clips], ['id', 'attempt', 'finish']),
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
  const updateControls = () =>
    on.controls?.({
      retrieve: [...clips].some((clip) => !clip.busy && cur !== clip),
      busy: !cur && (starting || [...clips].some((clip) => clip.busy)),
    });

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
    const name = tape.stamp(ext);
    let kept = true;
    try {
      await tape.add({ kind: 'video', blob, name });
    } catch {
      kept = false;
      tape.download(blob, name);
    }
    on.end({ capped, kept, name, size: blob.size });
  }

  async function checked(r, c) {
    if (r.ok) return r;
    if (r.status === 404) forget(c); // expired, failed, or already collected
    throw new Error((await r.json().catch(() => ({}))).error || r.status);
  }
  const post = (path, body) =>
    api('/api/record/' + path, {
      method: 'POST',
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
  async function collect(c, stopFirst, capped = false) {
    deactivate(c);
    if (stopFirst) {
      c.finish = true;
      persist();
      const r = await checked(await post('stop', { id: c.id }), c);
      capped ||= (await r.json()).capped;
    }
    const path = '/api/record/' + c.id;
    const r = await checked(await api(path), c);
    await save(
      await r.blob(),
      'mp4',
      capped || r.headers.get('X-Recording-Capped') === 'true',
    );
    forget(c);
    api(path, { method: 'DELETE' }).catch(() => {});
  }

  async function reconcileStart(c) {
    const r = await post('reconcile', { attempt: c.attempt });
    // Bridges without start receipts cannot attribute a lost reply to a tab.
    if (r.status === 404) return null;
    if (!r.ok) throw new Error('could not check recording start');
    const { clip } = await r.json();
    if (clip !== null && !clip?.id)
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
  async function restore({ reconnect = false, manual = false } = {}) {
    if (detached) return;
    for (const c of [...clips]) {
      if (c.busy || detached || !clips.has(c)) continue;
      c.busy = true;
      updateControls();
      try {
        if (c.attempt) {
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
        if (!detached && !cur)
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
      chunks,
      max: CAP_FALLBACK,
    };
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    rec.start(1000);
    activate(browser);
  }

  async function requestStart(c) {
    try {
      const r = await post('start', { attempt: c.attempt });
      if (!r.ok) {
        forget(c);
        if (r.status === 409)
          throw new Error('the camera is already recording');
        return null;
      }
      const state = await r.json();
      if (typeof state?.id !== 'string' || !state.id)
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
        const blob = await new Promise((resolve) => {
          c.rec.onstop = () =>
            resolve(
              new Blob(c.chunks, { type: c.rec.mimeType || 'video/webm' }),
            );
          c.rec.stop();
        });
        await save(blob, 'webm', capped);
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
