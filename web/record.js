// Bridge captures are MP4s. When scoped recording is unavailable, a playing
// live view can supply a WebM via MediaRecorder. Both paths save to the Tape.
import * as tape from './tape.js';

const CAP_FALLBACK = 600; // seconds, same as the bridge's default
const DOWNLOAD_ATTEMPTS = 3;

export function createRecorder({ api, video, isLive, on }) {
  let cur = null;

  function clearTimers(c) {
    clearInterval(c.timer);
    clearInterval(c.poll);
  }

  async function save(blob, ext, capped) {
    if (!blob.size) throw new Error('the clip is empty');
    const name = tape.stamp(ext);
    let kept = true;
    try {
      await tape.add({ kind: 'video', blob, name });
    } catch {
      kept = false; // no IndexedDB: offer the file instead
      tape.download(blob, name);
    }
    return { capped, kept, name, size: blob.size };
  }

  async function download(id, capped) {
    const path = `/api/record/${id}`;
    let blob;
    try {
      const r = await api(path);
      if (!r.ok) {
        const { error } = await r.json().catch(() => ({}));
        throw Object.assign(new Error(error || r.status), {
          retryable: r.status >= 500 || [408, 429].includes(r.status),
        });
      }
      blob = await r.blob();
    } catch (e) {
      e.retryable ??= true; // network or interrupted response body
      throw e;
    }
    const result = await save(blob, 'mp4', capped);
    api(path, { method: 'DELETE' }).catch(() => {});
    return result;
  }

  async function finishBridge(c, requestStop, capped) {
    let retry;
    try {
      if (requestStop) {
        const r = await api(`/api/record/${c.id}/stop`, { method: 'POST' });
        const j = await r.json();
        if (!r.ok || j.status === 'failed')
          throw new Error(j.error || r.status);
        capped ||= j.capped;
      }
      retry = () => download(c.id, capped);
      for (let attempt = 1; ; attempt++) {
        try {
          const result = await retry();
          cur = null;
          on.end(result);
          return;
        } catch (e) {
          if (!e.retryable || attempt >= DOWNLOAD_ATTEMPTS) throw e;
          await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
        }
      }
    } catch (e) {
      cur = null;
      on.error(
        `the recording did not come through (${e.message})`,
        e.retryable && retry,
      );
    }
  }

  function finish(c, requestStop, capped) {
    clearTimers(c);
    c.finishing ??= finishBridge(c, requestStop, capped);
    return c.finishing;
  }

  async function startBridge() {
    // Older bridges cannot dispatch this route. The matching bridge rejects
    // the old start route before it reserves the camera.
    const r = await api('/api/record/scoped/start', { method: 'POST' });
    if (r.status === 409) throw new Error('the camera is already recording');
    if (!r.ok) return false;
    const { id } = await r.json();
    if (!/^[0-9a-f]{12}$/.test(id)) throw new Error('invalid recording id');
    const c = (cur = { mode: 'bridge', id, t0: Date.now() });
    c.poll = setInterval(async () => {
      try {
        const response = await api('/api/record');
        if (!response.ok) return;
        const state = await response.json();
        if (cur === c && !c.finishing && state.recording?.id !== id)
          await finish(c, false, true);
      } catch {
        /* the next poll tries again */
      }
    }, 3000);
    return true;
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
    const c = (cur = { mode: 'browser', t0: Date.now(), rec });
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    c.done = new Promise((resolve) => {
      rec.addEventListener(
        'stop',
        async () => {
          clearTimers(c);
          try {
            const blob = new Blob(chunks, {
              type: rec.mimeType || 'video/webm',
            });
            const result = await save(blob, 'webm', c.capped);
            cur = null;
            on.end(result);
          } catch (e) {
            cur = null;
            on.error(`the recording did not come through (${e.message})`);
          } finally {
            resolve();
          }
        },
        { once: true },
      );
    });
    rec.start(1000);
  }

  return {
    get active() {
      return !!cur;
    },
    async start() {
      if (cur) return;
      try {
        if (!(await startBridge())) startFallback();
      } catch (e) {
        if (!(e instanceof TypeError)) {
          cur = null;
          return on.error(e.message);
        }
        try {
          startFallback();
        } catch (e2) {
          cur = null;
          return on.error(e2.message);
        }
      }
      const c = cur;
      c.timer = setInterval(() => {
        const s = Math.floor((Date.now() - c.t0) / 1000);
        on.tick(s);
        if (c.mode === 'browser' && s >= CAP_FALLBACK) this.stop(true);
      }, 1000);
      on.start(c.mode);
    },
    async stop(capped = false) {
      const c = cur;
      if (!c) return;
      if (c.mode === 'bridge') return finish(c, true, capped);
      if (c.rec.state !== 'inactive') {
        c.capped = capped;
        c.rec.stop();
      }
      return c.done;
    },
  };
}
