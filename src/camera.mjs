// One long-lived signed-in session with the camera's own web page (headless Chromium).
// Credentials come from the macOS Keychain item "tethys-camera" (this camera's credential; the name stays); nothing secret is logged.
/* global acs, g_ref, window -- these run inside the camera's own web page (page.evaluate), where the page defines them */
import { execFile } from 'node:child_process';
import { chromium } from 'playwright-core';

const IP = process.env.CAMERA_IP || '192.168.187.254';
const KEYCHAIN_READ_TIMEOUT_MS = 10_000;
let session = null; // owns Chromium and its tab, including during sign-in
let page = null;
let shutdownVersion = 0;
let deviceId = '';
let signedInAt = 0;
let chain = Promise.resolve(); // one camera operation at a time

async function credentials(remaining, signal) {
  // Keychain can wait for user interaction even on calls with no deadline.
  const read = (...flags) =>
    new Promise((resolve, reject) => {
      execFile(
        'security',
        ['find-generic-password', '-s', 'tethys-camera', ...flags],
        {
          encoding: 'utf8',
          signal,
          timeout: Math.min(
            KEYCHAIN_READ_TIMEOUT_MS,
            remaining?.() ?? Infinity,
          ),
          killSignal: 'SIGKILL',
        },
        (err, stdout) => {
          if (err) reject(new Error('could not read the camera Keychain item'));
          else resolve(stdout);
        },
      );
    });
  const item = await read();
  const id = (item.match(/"acct"<blob>="([^"]*)"/) || [])[1];
  const pass = (await read('-w')).trim();
  if (!id || !pass)
    throw new Error(
      'Keychain item tethys-camera needs an account (device id) and a password',
    );
  return { id, pass };
}

async function bestEffort(work, timeout) {
  let timer;
  try {
    await Promise.race([
      new Promise((resolve) => (timer = setTimeout(resolve, timeout))),
      work(),
    ]);
  } catch {
    /* the page or browser may already be gone */
  } finally {
    clearTimeout(timer);
  }
}

async function dispose(owner) {
  // Sign out the way the camera's own page does (its logout sends
  // cacs_logout_req) before closing, instead of dropping the session. Owner
  // report 2026-11-09: a sound from the camera after the bridge stops, until
  // it starts again; an abandoned session is the suspect (unconfirmed).
  // Q1286: a sign-in already submitted may still be answered after that
  // logout, so watch for its SID within the same budget and log it out too.
  if (owner.tab) {
    await bestEffort(
      () =>
        owner.tab.evaluate(async (submitted) => {
          const wait = (ms) => new Promise((done) => setTimeout(done, ms));
          const ctrl = (msg) => {
            try {
              return acs.ctrl(msg);
            } catch {
              return undefined; // keep watching even if one call fails
            }
          };
          const sid = () => ctrl({ type: 'get_info' })?.sid;
          const logout = () => ctrl({ type: 'logout', data: {} });
          const start = Date.now();
          const hadSid = Boolean(sid());
          logout();
          if (submitted && !hadSid) {
            while (Date.now() - start < 1000) {
              await wait(25);
              if (sid()) {
                logout();
                return wait(800);
              }
            }
          }
          return wait(Math.max(0, 800 - (Date.now() - start)));
        }, owner.submitted),
      2000,
    );
  }
  await bestEffort(() => owner.browser.close(), 5000);
}

function close(owner = session) {
  if (!owner) return;
  if (session === owner) page = null;
  owner.closing ??= dispose(owner).finally(() => {
    if (session === owner) session = null;
  });
  return owner.closing;
}

async function signIn(remaining, signal) {
  await close();
  remaining();
  const { id, pass } = await credentials(remaining, signal);
  const browser = await chromium.launch({ timeout: remaining() });
  const owner = { browser, tab: null, closing: null, submitted: false };
  try {
    remaining(); // A late launch still owns its browser, even after shutdown.
    session = owner;
    const tab = (owner.tab = await browser.newPage());
    remaining();
    await tab.goto(`http://${IP}/`, {
      waitUntil: 'networkidle',
      timeout: 20000,
    });
    await tab.waitForTimeout(1500);
    if (await tab.isEnabled('#signin_name')) await tab.fill('#signin_name', id);
    await tab.click('#signin_show_pw');
    await tab.fill('#signin_pw', pass);
    remaining();
    owner.submitted = true; // teardown must watch for a late SID from here on
    await tab.click('#sign_in');
    await tab.waitForFunction(
      () => window.acs && acs.ctrl && acs.ctrl({ type: 'get_info' }).sid,
      null,
      { timeout: 15000 },
    );
    await tab.waitForTimeout(1500);
    remaining();
    page = tab;
    deviceId = id;
    signedInAt = Date.now();
  } catch (error) {
    await close(owner);
    throw error;
  }
}

// Send one ccm message from inside the page; resolves to the reply message.
function send(name, extra, timeout = 10000) {
  return page.evaluate(
    ([sn, name, extra, timeout]) =>
      new Promise((resolve) => {
        const nid = () => acs.create_nid(acs.ctrl({ type: 'get_info' }));
        const timer = setTimeout(
          () => resolve({ ret: { code: 'timeout' } }),
          timeout,
        );
        acs.send_msg(
          name,
          { sess: { nid: nid(), sn }, ...extra },
          (_a, msg) => {
            clearTimeout(timer);
            resolve(msg || { ret: { code: 'empty' } });
          },
          { ip: g_ref.server_device, to: 'ccm' },
        );
      }),
    [deviceId, name, extra, timeout],
  );
}

const failed = (msg) => !msg || (msg.ret && msg.ret.code);

async function enqueue(work, remaining, signal) {
  const version = shutdownVersion;
  const check = () => {
    signal?.throwIfAborted();
    if (version !== shutdownVersion) throw new Error('camera session closed');
    return remaining?.();
  };
  check();
  let abort;
  const aborted =
    signal &&
    new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
    });
  const next = chain.then(async () => {
    check(); // A canceled waiter never touches the current owner's session.
    if (!aborted) return work(check);
    try {
      return await Promise.race([work(check), aborted]);
    } finally {
      // Playwright cannot cancel an individual evaluation or request.get.
      // Retire this session before handing the queue to the next operation.
      if (signal.aborted) await close();
    }
  });
  chain = next.catch(() => {});
  try {
    return await (aborted ? Promise.race([next, aborted]) : next);
  } finally {
    if (abort) signal.removeEventListener('abort', abort);
  }
}

// Run fn(); retry once after signing in again only while it is safe to resend.
async function withSession(
  fn,
  { signal, deadline, remaining, retry = () => true } = {},
) {
  signal?.throwIfAborted();
  // A settling probe uses the session that just moved. Leave any slow
  // reconnect to the main snapshot so the probe cannot hold the queue.
  if (deadline !== undefined) {
    if (!page) throw new Error('no active camera session');
    return fn();
  }
  for (let attempt = 0; ; attempt++) {
    if (!page) await signIn(remaining, signal);
    signal?.throwIfAborted();
    remaining?.();
    const owner = session;
    try {
      return await fn();
    } catch (error) {
      await close(owner);
      if (attempt || !retry()) throw error;
      signal?.throwIfAborted();
      remaining?.();
    }
  }
}

function run(fn, options) {
  return enqueue(
    (remaining) => withSession(fn, { ...options, remaining }),
    options?.remaining,
    // Settling probes already bound each camera stage to their deadline, so
    // reaching it leaves the session alone. A departed caller (`cancel`)
    // still releases the queue, retiring a read Playwright cannot stop (Q1521).
    options?.deadline === undefined ? options?.signal : options?.cancel,
  );
}

async function call(name, extra, timeout) {
  const msg = await send(name, extra, timeout);
  if (failed(msg))
    throw new Error(`${name} failed: ${msg.ret?.code || 'no reply'}`);
  return msg;
}

// `cancel` (with a deadline) is the original caller leaving: it gives up the
// read's place in the camera queue, unlike the deadline itself.
export function snapshot(profile = 'p0', { signal, deadline, cancel } = {}) {
  if (!['p0', 'p1'].includes(profile)) profile = 'p0';
  const remaining = () => {
    signal?.throwIfAborted();
    if (deadline === undefined) return undefined;
    const ms = Math.ceil(deadline - performance.now());
    if (ms <= 0) throw new Error('snapshot deadline expired');
    return ms;
  };
  return run(
    async () => {
      const tab = page;
      const msg = await call(
        'ccm_snapshot',
        { token: profile },
        Math.min(10000, remaining() ?? 10000),
      );
      remaining();
      const url = await tab.evaluate(
        ([sn, token]) =>
          `http://${g_ref.server_device}/ccm/ccm_pic_get.jpg?hfrom_handle=887330&dsess=1&dsess_nid=${acs.create_nid(acs.ctrl({ type: 'get_info' }))}&dsess_sn=${sn}&dtoken=${token}`,
        [deviceId, msg.token],
      );
      const res = await tab.request.get(url, { timeout: remaining() });
      remaining();
      const body = await res.body();
      if (res.status() !== 200 || body.length < 1000)
        throw new Error('picture download failed');
      return body;
    },
    { signal, deadline, cancel, remaining },
  );
}

// moveSent stays false through queueing, sign-in and the read-only session
// check. Once the motor call starts, a failure may follow an accepted step.
export async function move(dx, dy, speed = 100) {
  let sent = false;
  try {
    await run(
      async () => {
        const tab = page;
        await tab.evaluate(() => {
          if (!acs.ctrl({ type: 'get_info' })?.sid)
            throw new Error('camera session is no longer signed in');
        });
        if (page !== tab) throw new Error('camera session closed');
        const sp = { x: speed, y: speed, space: '' };
        // Once dispatched, a missing reply cannot tell us whether the motor
        // queued the step. Sending it again can double a guarded trip (Q1546).
        sent = true;
        await call('ccm_ptz_ctl', {
          token: 'ptz0',
          trans: {
            pan_tilt: { x: dx, y: dy, space: '' },
            _deprecated_zoom: { x: 0, space: '' },
          },
          speed: { pan_tilt: sp, _deprecated_zoom: { x: 0, space: '' } },
        });
      },
      { retry: () => !sent },
    );
  } catch (e) {
    throw Object.assign(e instanceof Error ? e : new Error(String(e)), {
      moveSent: sent,
    });
  }
}

async function readConf() {
  const msg = await call('ccm_video_srcs_get', {});
  const conf = msg.vss?.[0]?.extension?.conf;
  if (!conf) throw new Error('image settings not found');
  return conf;
}

// mode 'night' = forced infrared; 'auto' = automatic (the factory value, mode "").
export function setNight(mode) {
  return run(async () => {
    const conf = await readConf();
    conf.mode = mode === 'night' ? 'night' : '';
    await call('ccm_img_set', { token: 'vs0', conf });
    return (await readConf()).mode === 'night' ? 'night' : 'auto';
  });
}

async function readStatus() {
  const conf = await readConf();
  return {
    connected: true,
    night:
      conf.mode === 'night' ? 'night' : conf.mode === '' ? 'auto' : conf.mode,
    inNightVision: conf.day_or_night === 2,
    signedInSeconds: Math.round((Date.now() - signedInAt) / 1000),
  };
}

// Two cold sign-ins and reads can take 103.5 s even before page creation and
// form waits. One budget covers those steps, the retry and any queue wait.
const STATUS_BUDGET_MS = 120_000;

export async function status({ signal } = {}) {
  const end = performance.now() + STATUS_BUDGET_MS;
  const error = new Error('the camera did not answer in time');
  let timedOut = false;
  const remaining = () => {
    const ms = Math.ceil(end - performance.now());
    if (timedOut || ms <= 0) throw error;
    return ms;
  };
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(error);
    }, STATUS_BUDGET_MS);
  });
  try {
    const work = enqueue(async (remaining) => {
      try {
        const result = await Promise.race([
          withSession(readStatus, { signal, remaining }),
          expired,
        ]);
        remaining();
        return result;
      } finally {
        if (timedOut || performance.now() >= end) {
          // Interrupt pending page actions and release the queue. Late launch
          // or sign-in completions check their deadline before installing a session.
          await close();
        }
      }
    }, remaining);
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}

// A fresh rtsp address; each works for one connection only.
// profile 'p0' = main stream (1080p), 'p1' = sub stream (smaller, faster)
export function streamUrl(profile = 'p0') {
  return run(async () => {
    const msg = await call('ccm_play', {
      setup: { stream: 'RTP_Unicast', trans: { proto: 'rtsp' } },
      token: profile === 'p1' ? 'p1' : 'p0',
    });
    const url = msg.uri?.url || msg.uri;
    if (typeof url !== 'string' || !url.startsWith('rtsp://'))
      throw new Error('no stream address');
    return url;
  });
}

export async function shutdown() {
  shutdownVersion++;
  return close();
}

// Raw read of one message (used by info readers; the caller decides what to expose).
export function raw(name, extra = {}) {
  return run(() => call(name, extra));
}

const safe = (fn) => fn().catch(() => null);
const pick = (o, ks) =>
  Object.fromEntries(
    ks.filter((k) => o && o[k] !== undefined).map((k) => [k, o[k]]),
  );

// Read-only information for the settings panel. Serial, MAC and nickname are never included.
export function info() {
  return run(infoNow);
}
async function infoNow() {
  const [i, n, d, k, v, m, al] = await Promise.all(
    [
      ['ccm_info_get'],
      ['ccm_net_get'],
      ['ccm_date_get'],
      ['ccm_disk_get'],
      ['ccm_video_srcs_get'],
      ['ccm_mic_get'],
      ['ccm_alert_action_get'],
    ].map(([name]) => safe(() => call(name, {}))),
  );
  const nic = n?.info?.ifs?.[0];
  const disk = k?.disks?.[0];
  const conf = v?.vss?.[0]?.extension?.conf;
  const pad = (x) => String(x).padStart(2, '0');
  const u = d?.utc_date;
  return {
    system: i && {
      type: i.type,
      version: i.ver,
      model: 'Tethys 825-C (internal F300)',
    },
    network: nic && {
      link: nic.phy?.info?.stat,
      mtu: nic.phy?.conf?.mtu,
      mode: nic.ipv4?.conf?.mode,
      ip: nic.ipv4?.info?.ip,
      dns: n.info.dns?.info?.dns,
    },
    date: u && {
      utc: `${u.date.year}-${pad(u.date.mon)}-${pad(u.date.day)} ${pad(u.time.hour)}:${pad(u.time.min)}:${pad(u.time.sec)}`,
    },
    disk: disk && pick(disk, ['stat', 'size', 'available_size', 'used_size']),
    image: conf && {
      resolution: v.vss[0].resolution,
      framerate: v.vss[0].framerate,
      mode: conf.mode || 'auto',
      dayOrNight: conf.day_or_night,
      brightness: conf.brightness,
      contrast: conf.contrast,
      saturation: conf.color_saturation,
      sharpness: conf.sharpness,
      wdr: conf.wide_dynamic_range?.mode,
      backlight: conf.backlight_compensation?.mode,
      whiteBalance: conf.white_balance?.mode,
      exposure: conf.exposure?.mode,
    },
    mic: m?.conf?.[0] && pick(m.conf[0], ['level', 'silent']),
    alerts: al && { enabled: al.Enable ?? al.enable ?? null },
  };
}

const clampN = (n, lo, hi) => Math.max(lo, Math.min(hi, Math.round(n)));
// Number(null) is 0: never let a missing value mute or zero a setting. Checked
// before the camera queue, so a bad value never costs a session.
function checkSetting(n) {
  if (typeof n !== 'number' || !Number.isFinite(n))
    throw new Error('setting must be a number');
}

// Image settings: brightness, contrast, saturation 0-100, sharpness 0-10. Applies to the current
// settings and to the day or night set in use. The whole conf is written back, as the web app does.
export async function setImage(p) {
  for (const name of ['brightness', 'contrast', 'saturation', 'sharpness'])
    if (p[name] !== undefined) checkSetting(p[name]);
  return run(async () => {
    const conf = await readConf();
    const set = (key, name, lo, hi) => {
      if (p[name] === undefined) return;
      const val = clampN(p[name], lo, hi);
      conf[key] = val;
      const set =
        conf.day_or_night === 2 || conf.mode === 'night'
          ? conf.night
          : conf.day;
      if (set) set[key] = val;
    };
    set('brightness', 'brightness', 0, 100);
    set('contrast', 'contrast', 0, 100);
    set('color_saturation', 'saturation', 0, 100);
    set('sharpness', 'sharpness', 0, 10);
    await call('ccm_img_set', { token: 'vs0', conf });
    return (await infoNow()).image;
  });
}

export async function setMic(level) {
  checkSetting(level);
  return run(async () => {
    const m = await call('ccm_mic_get', {});
    const entry = { ...m.conf[0], level: clampN(level, 0, 100) };
    await call('ccm_mic_set', { conf: entry, force_persistence: 1 });
    return (await call('ccm_mic_get', {})).conf[0].level;
  });
}

// Set the camera clock (UTC) from this computer's time. The camera has no time source of its own.
export function setClock() {
  return run(async () => {
    const t = new Date();
    await call('ccm_date_set', {
      type: 'manually',
      daylight_savings: 0,
      utc_date: {
        time: {
          hour: t.getUTCHours(),
          min: t.getUTCMinutes(),
          sec: t.getUTCSeconds(),
        },
        date: {
          year: t.getUTCFullYear(),
          mon: t.getUTCMonth() + 1,
          day: t.getUTCDate(),
        },
      },
    });
    return (await infoNow()).date;
  });
}

// A fresh rtmp address to publish speech to. Request one ONLY when a publish follows at once:
// an address nobody publishes to jams the speaker until the camera restarts (docs/discovery.md step 13).
// Once ccm_talk is dispatched, a lost reply cannot tell us whether the camera
// allocated an address. Asking again could leave that one unpublished, so the
// outcome is reported as unknown instead of resent (GJR-03, like Q1546).
export async function talkUrl() {
  let sent = false;
  try {
    return await run(
      async () => {
        sent = true;
        const msg = await call('ccm_talk', {
          setup: { stream: 'RTP_Unicast', trans: { proto: 'rtmp' } },
          token: 'p0',
        });
        const url = msg.uri?.url || msg.uri;
        if (typeof url !== 'string' || !url.startsWith('rtmp://'))
          throw new Error('no talk address');
        return url;
      },
      { retry: () => !sent },
    );
  } catch (e) {
    throw Object.assign(e instanceof Error ? e : new Error(String(e)), {
      talkSent: sent,
    });
  }
}
