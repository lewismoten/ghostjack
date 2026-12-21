// Q1275: exercise the real adapter and Chromium with a loopback sign-in form.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import { chromium } from 'playwright-core';

for (const hasSid of [true, false]) {
  const timing = hasSid ? 'during the final settle' : 'after the SID timeout';
  test('Q1275 shutdown ' + timing, async (t) => {
    const events = [];
    const checked = Promise.withResolvers();
    const server = createServer((req, res) => {
      if (req.url === '/') {
        res.setHeader('Content-Type', 'text/html');
        res.end(`<!doctype html>
          <input id="signin_name"><button id="signin_show_pw"></button>
          <input id="signin_pw"><button id="sign_in"></button>
          <script>
            let signedIn = false, checked = false;
            sign_in.onclick = async () => {
              await fetch('/sign-in', { method: 'POST' });
              signedIn = true;
            };
            window.acs = { ctrl({ type }) {
              if (type === 'get_info') {
                if (!signedIn) return {};
                if (!checked) navigator.sendBeacon('/sid-check');
                checked = true;
                return { sid: ${hasSid ? "'fixture'" : 'null'} };
              }
              if (type === 'logout') navigator.sendBeacon('/logout');
            } };
          </script>`);
      } else if (req.method === 'POST') {
        events.push(req.url);
        res.end();
        if (req.url === '/sid-check') checked.resolve();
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
    const camera = await import('../src/camera.mjs?sid=' + hasSid);
    t.after(() => camera.shutdown());

    const status = camera.status();
    await Promise.race([checked.promise, status]);
    const rejected = assert.rejects(status, hasSid ? undefined : /15000ms/);
    const expected = ['/sign-in', '/sid-check', '/logout', 'disconnected'];
    if (!hasSid) {
      await rejected;
      assert.deepEqual(events, expected, 'failed sign-in cleans up itself');
    }
    await camera.shutdown();
    await rejected;
    assert.deepEqual(events, expected);
  });
}
