// Q1168: the connected page shows an open ask with answer buttons on connect
// and after a reload, and answers it by keyboard and by touch. A real bridge
// (fake camera, slow stand-in for macOS `say`) runs on a private loopback port
// in a disposable copy; bundled headless Chromium drives the page served by it.
// Run: node tools/ask-page-test.mjs
/* global document */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright-core';

const PORT = 6147; // a test port; never the real bridge's 8787 or 5173
const BASE = `http://127.0.0.1:${PORT}`;
const home = mkdtempSync(join(tmpdir(), 'gj-ask-page-'));
const ROOT = join(home, 'bridge');
for (const name of ['src', 'web', 'tools/fake-camera.mjs'])
  cpSync(new URL('../' + name, import.meta.url), join(ROOT, name), {
    recursive: true,
  });
const CAP = join(ROOT, 'captures');
mkdirSync(CAP, { recursive: true });
mkdirSync(join(home, 'bin'));
// Synthesis takes 20 seconds, so each ask stays "asking" while the page works.
writeFileSync(
  join(home, 'bin', 'say'),
  '#!/bin/sh\ncat >/dev/null\nwhile test "$#" -gt 0; do\n  if test "$1" = -o; then output=$2; fi\n  shift\ndone\nsleep 20\nhead -c 2048 /dev/zero > "$output"\n',
);
chmodSync(join(home, 'bin', 'say'), 0o755);

const server = spawn(process.execPath, [join(ROOT, 'src', 'server.mjs')], {
  env: {
    ...process.env,
    HOME: home,
    TMPDIR: home,
    GJ_LOCK_PARENT: home,
    HOST: '127.0.0.1',
    PORT: String(PORT),
    PATH: `${join(home, 'bin')}:${process.env.PATH}`,
    FFMPEG: process.env.FFMPEG || '/opt/homebrew/bin/ffmpeg',
    GJ_FAKE_CAMERA: join(ROOT, 'tools', 'fake-camera.mjs'),
    GJ_SAY_PACE: 'fast',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
server.stdout.on('data', (d) => (log += d));
server.stderr.on('data', (d) => (log += d));

let token = '';
const api = (method, path, body) =>
  fetch(BASE + path, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: body && JSON.stringify(body),
  });
async function openAsk(question) {
  const r = await api('POST', '/api/ask', {
    question,
    choices: ['Yes', 'No'],
    other: true,
    listen: 1,
  });
  assert.equal(r.status, 202, await r.clone().text());
  return (await r.json()).id;
}
async function settled(id) {
  for (let i = 0; i < 40; i++) {
    const a = await (await api('GET', `/api/ask/${id}`)).json();
    if (a.status !== 'asking' && a.status !== 'listening') return a;
    await sleep(100);
  }
  assert.fail('the ask stayed open');
}

let passed = 0,
  failed = 0;
async function run(name, fn) {
  try {
    await fn();
    const open = await (await api('GET', '/api/ask/pending')).json();
    assert.equal(open.id, null, 'no ask left open');
    passed++;
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}\n${e.stack || e}`);
    const open = await (await api('GET', '/api/ask/pending')).json();
    if (open.id)
      await api('POST', `/api/ask/${open.id}/answer`, { choice: 'a' });
  }
}

let browser;
try {
  for (let i = 0; i < 100 && !/bridge on/.test(log); i++) await sleep(100);
  if (!/bridge on/.test(log)) throw new Error(`bridge did not start: ${log}`);
  token = readFileSync(
    join(home, '.config', 'ghostjack', 'token'),
    'utf8',
  ).trim();
  browser = await chromium.launch();

  // Opens the page connected to the bridge and counts its pending-ask polls.
  async function connectedPage(options) {
    const context = await browser.newContext(options);
    await context.addInitScript(
      ([base, token]) => {
        localStorage.setItem('bridge', base);
        localStorage.setItem('token', token);
      },
      [BASE, token],
    );
    const page = await context.newPage();
    const polls = { count: 0 };
    page.on('request', (r) => {
      if (r.url().endsWith('/api/ask/pending')) polls.count++;
    });
    await page.goto(BASE + '/');
    return { context, page, polls };
  }
  async function showsAsk(page, polls, question) {
    const before = polls.count;
    await page
      .locator('#askQ', { hasText: question })
      .waitFor({ state: 'visible', timeout: 8000 });
    assert.ok(polls.count > before, 'the page asked the bridge for the ask');
    for (const name of ['A: Yes', 'B: No'])
      assert.ok(
        await page.getByRole('button', { name, exact: true }).isVisible(),
        name,
      );
    assert.ok(
      await page.getByRole('textbox', { name: 'Another answer' }).isVisible(),
    );
    assert.equal(
      await page.locator('#askBar').getAttribute('aria-labelledby'),
      'askQ',
    );
    assert.ok(
      await page.evaluate(
        () =>
          document.documentElement.scrollWidth <=
          document.documentElement.clientWidth,
      ),
      'no horizontal scroll',
    );
  }

  await run(
    '320 wide touch: shows the ask, survives reload, answers by tap',
    async () => {
      const id = await openAsk('Is the kettle off?');
      const { context, page, polls } = await connectedPage({
        viewport: { width: 320, height: 700 },
        hasTouch: true,
        isMobile: true,
      });
      await showsAsk(page, polls, 'Is the kettle off?');
      // Theme switch by keyboard, as in the review: open the Deck tab, then
      // activate the theme button, both with Enter.
      await page.locator('#tab-deck').focus();
      await page.keyboard.press('Enter');
      await page.locator('#theme').waitFor({ state: 'visible' });
      await page.locator('#theme').focus();
      await page.keyboard.press('Enter');
      assert.equal(
        await page.evaluate(() => document.documentElement.dataset.theme),
        'light',
      );
      const open = await (await api('GET', `/api/ask/${id}`)).json();
      assert.equal(open.status, 'asking', 'still pending before the reload');
      await page.reload();
      await showsAsk(page, polls, 'Is the kettle off?');
      await page.getByRole('button', { name: 'B: No', exact: true }).tap();
      const a = await settled(id);
      assert.equal(a.status, 'answered');
      assert.equal(a.choice, 'b');
      assert.equal(a.source, 'button');
      await page.locator('#status', { hasText: 'Answer sent.' }).waitFor();
      assert.ok(await page.locator('#askBar').isHidden());
      await context.close();
    },
  );

  await run(
    '1440 wide keyboard: reload, then Tab to a choice and press Enter',
    async () => {
      const id = await openAsk('Window closed?');
      const { context, page, polls } = await connectedPage({
        viewport: { width: 1440, height: 900 },
      });
      await showsAsk(page, polls, 'Window closed?');
      await page.reload();
      await showsAsk(page, polls, 'Window closed?');
      let reached = false;
      for (let i = 0; i < 300 && !reached; i++) {
        await page.keyboard.press('Tab');
        reached = await page.evaluate(
          () => document.activeElement?.textContent === 'A: Yes',
        );
      }
      assert.ok(reached, 'the first choice is reachable by Tab');
      await page.keyboard.press('Enter');
      const a = await settled(id);
      assert.equal(a.status, 'answered');
      assert.equal(a.choice, 'a');
      await context.close();
    },
  );

  await run('keyboard Other answer: type and press Enter', async () => {
    const id = await openAsk('Anything else?');
    const { context, page, polls } = await connectedPage({
      viewport: { width: 390, height: 800 },
      colorScheme: 'dark',
    });
    await showsAsk(page, polls, 'Anything else?');
    const box = page.getByRole('textbox', { name: 'Another answer' });
    await box.focus();
    await page.keyboard.type('the door');
    await page.keyboard.press('Enter');
    const a = await settled(id);
    assert.equal(a.choice, 'other');
    assert.equal(a.transcript, 'the door');
    await context.close();
  });
} catch (e) {
  failed++;
  console.log('FAIL', e.stack || e);
} finally {
  await browser?.close();
  server.kill('SIGTERM');
  await sleep(300);
  server.kill('SIGKILL');
  if (existsSync(home)) rmSync(home, { recursive: true, force: true });
  console.log(`Passed ${passed}, failed ${failed}.`);
  process.exit(failed ? 1 : 0);
}
