// Loaded only in the disposable bridge. Keep the real status queue and retry,
// and stand in for the Keychain and the camera's Playwright page.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { syncBuiltinESMExports } from 'node:module';
import { chromium } from 'playwright-core';
export { status, shutdown } from '../../src/camera.mjs';

const firstRead = Promise.withResolvers();
const firstClosed = Promise.withResolvers();
const replacement = Promise.withResolvers();
let requests = 0;
let reads = 0;
let launches = 0;

channel('http.server.request.start').subscribe(({ request, response }) => {
  if (request.url !== '/api/status') return;
  if (++requests === 1) response.once('close', firstClosed.resolve);
  if (requests === 2) replacement.resolve();
});

childProcess.execFile = (_cmd, _args, _opts, done) =>
  done(null, '"acct"<blob>="fixture"');
syncBuiltinESMExports();
chromium.launch = async () => {
  launches++;
  return {
    close() {},
    newPage: () => ({
      goto() {},
      waitForTimeout() {},
      isEnabled() {},
      click() {},
      fill() {},
      waitForFunction() {},
      async evaluate(_fn, args) {
        if (!args) return; // logout
        assert.equal(args[1], 'ccm_video_srcs_get');
        if (++reads === 1) {
          firstRead.resolve();
          await Promise.all([firstClosed.promise, replacement.promise]);
          return { ret: { code: 'timeout' } };
        }
        return { vss: [{ extension: { conf: { mode: `read-${reads}` } } }] };
      },
    }),
  };
};

export async function info() {
  await firstRead.promise;
  return { reads, launches };
}
