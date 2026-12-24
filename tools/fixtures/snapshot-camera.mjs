// The disposable bridge runs the production snapshot queue against a loopback
// camera. Observe arrival and rejection before the client checks the queue.
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { chromium } from 'playwright-core';
import * as camera from '../../src/camera.mjs';

export { move, shutdown } from '../../src/camera.mjs';

childProcess.execFile = (_cmd, _args, _options, done) =>
  done(null, '"acct"<blob>="fixture"');
syncBuiltinESMExports();

// Use the installed Chromium from the parent. The test home has no cache.
const launch = chromium.launch.bind(chromium);
chromium.launch = (options) =>
  launch({ ...options, executablePath: process.env.GJ_TEST_CHROMIUM });

let entered = 0;
let canceled = 0;
export const info = () => ({ entered, canceled });

export async function snapshot(profile, options) {
  entered++;
  try {
    return await camera.snapshot(profile, options);
  } catch (error) {
    if (error.name === 'AbortError') canceled++;
    throw error;
  }
}
