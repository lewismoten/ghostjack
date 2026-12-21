// Q1275: exercise the real adapter and Chromium with a loopback sign-in form.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';

const cases = [
  {
    id: 'settle',
    hasSid: true,
    name: 'Q1275 shutdown during the final settle',
  },
  {
    id: 'timeout',
    hasSid: false,
    name: 'Q1275 shutdown after the SID timeout',
  },
  {
    id: 'late-login',
    hasSid: true,
    holdSignIn: true,
    name: 'Q1286 shutdown while the sign-in response is still pending',
  },
];

for (const { id, hasSid, holdSignIn, name } of cases) {
  test(name, async (t) => {
    const events = [];
    const checked = Promise.withResolvers();
    const posted = Promise.withResolvers();
    const loggedOut = Promise.withResolvers();
    let sessionActive = false; // the loopback camera's view of the session
    const server = createServer((req, res) => {
      if (req.url === '/') {
        res.setHeader('Content-Type', 'text/html');
        res.end(`<!doctype html>
          <input id="signin_name"><button id="signin_show_pw"></button>
          <input id="signin_pw"><button id="sign_in"></button>
          <script>
            let signedIn = false, checked = false;
            const sid = () => (signedIn ? ${hasSid ? "'fixture'" : 'null'} : null);
            sign_in.onclick = async () => {
              await fetch('/sign-in', { method: 'POST' });
              signedIn = true;
            };
            window.acs = { ctrl({ type }) {
              if (type === 'get_info') {
                if (!signedIn) return {};
                if (!checked) navigator.sendBeacon('/sid-check');
                checked = true;
                return { sid: sid() };
              }
              if (type === 'logout') navigator.sendBeacon('/logout', sid() ?? '');
            } };
          </script>`);
      } else if (req.method === 'POST') {
        let body = '';
        req.setEncoding('utf8');
        req.on('data', (chunk) => (body += chunk));
        req.on('end', async () => {
          if (req.url === '/logout') {
            events.push(body ? '/logout ' + body : '/logout');
            if (body && body === 'fixture') sessionActive = false;
            loggedOut.resolve();
          } else events.push(req.url);
          if (req.url === '/sign-in') {
            posted.resolve();
            // Hold the reply until 50ms after the page's first logout.
            if (holdSignIn) await loggedOut.promise.then(() => delay(50));
            sessionActive = hasSid;
          }
          res.end();
          if (req.url === '/sid-check') checked.resolve();
        });
      } else res.writeHead(404).end();
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    t.after(() => new Promise((resolve) => server.close(resolve)));

    t.mock.method(childProcess, 'execFile', (_cmd, args, _options, done) =>
      done(null, args.includes('-w') ? 'fixture' : '"acct"<blob>="fixture"'),
    );
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    const launch = chromium.launch.bind(chromium);
    t.mock.method(chromium, 'launch', async (opts) => {
      const browser = await launch(opts);
      browser.once('disconnected', () => events.push('disconnected'));
      return browser;
    });
    const previousIP = process.env.CAMERA_IP;
    process.env.CAMERA_IP = '127.0.0.1:' + server.address().port;
    t.after(() => {
      if (previousIP === undefined) delete process.env.CAMERA_IP;
      else process.env.CAMERA_IP = previousIP;
    });
    const camera = await import('../src/camera.mjs?case=' + id);
    t.after(() => camera.shutdown());

    const status = camera.status();
    if (holdSignIn) {
      await Promise.race([posted.promise, status]);
      const rejected = assert.rejects(status);
      await camera.shutdown();
      await rejected;
      assert.deepEqual(
        events.filter((e) => e !== '/sid-check'),
        ['/sign-in', '/logout', '/logout fixture', 'disconnected'],
      );
      assert.equal(sessionActive, false, 'the late session is logged out');
      return;
    }
    await Promise.race([checked.promise, status]);
    const rejected = assert.rejects(status, hasSid ? undefined : /15000ms/);
    const expected = [
      '/sign-in',
      '/sid-check',
      hasSid ? '/logout fixture' : '/logout',
      'disconnected',
    ];
    if (!hasSid) {
      await rejected;
      assert.deepEqual(events, expected, 'failed sign-in cleans up itself');
    }
    await camera.shutdown();
    await rejected;
    assert.deepEqual(events, expected);
    assert.equal(sessionActive, false, 'no camera session left active');
  });
}
