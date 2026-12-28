// Run offline browser cases against an ephemeral loopback server.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';

// Native image work (canvas JPEG encodes, bitmap decodes) runs on the
// browser's own threads and ignores the simulated clock, so a loaded host
// slows it independently of the case's logic. A case may spend at most this
// much extra time in phases it marks with page.nativePhase (Q1226).
export const NATIVE_BUDGET_MS = 10000;

export async function runSphereTests(cases, timeoutMs = 10000) {
  // GJ_ONLY selects a substring of the case name. SPHERE_TEST_FILTER is
  // its older alias. An explicit GJ_ONLY takes precedence when both are set.
  const filter = process.env.GJ_ONLY || process.env.SPHERE_TEST_FILTER;
  const selected = filter
    ? cases.filter(([name]) => name.includes(filter))
    : cases;
  console.log(`Selected ${selected.length} of ${cases.length} cases.`);
  if (filter && !selected.length) {
    console.error(`No cases match ${JSON.stringify(filter)}.`);
    process.exitCode = 1;
    return;
  }
  const moduleSource =
    (await readFile(new URL('../web/sphere.js', import.meta.url), 'utf8')) +
    '\nexport { saves as testPendingSaves };\n';
  let partialAnswers = 0,
    closedAnswers = 0;
  const server = createServer((req, res) => {
    if (req.url === '/question-fixture' && req.method === 'POST') {
      partialAnswers++;
      res.on('close', () => closedAnswers++);
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.write('{"error":');
      return;
    }
    if (req.url === '/question-fixture-stats') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ partialAnswers, closedAnswers }));
    }
    // Q840: native fetch resolves at headers, but JSON cannot finish. Only the
    // partial-body cases let this request through the page's offline routes.
    if (req.url === '/A/api/aim' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.flushHeaders();
      res.write('{"pan":');
      return; // Deliberately never end; the page must abort the body read.
    }
    if (req.url === '/partial-recall.jpg') {
      res.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Content-Length': 65536,
      });
      res.flushHeaders();
      res.write(Buffer.alloc(4096));
      return; // Keep the remaining bytes pending until the recall aborts.
    }
    res.setHeader(
      'Content-Type',
      req.url === '/sphere.js' ? 'text/javascript' : 'text/html',
    );
    res.end(
      req.url === '/sphere.js'
        ? moduleSource
        : '<!doctype html><title>Sphere storage tests</title>',
    );
  });
  let browser;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      // GJ_TEST_PORT pins the loopback port; otherwise any free port.
      server.listen(
        Number(process.env.GJ_TEST_PORT) || 0,
        '127.0.0.1',
        resolve,
      );
    });
    browser = await chromium.launch();
    let failed = 0;
    for (const [name, test, caseTimeoutMs = timeoutMs] of selected) {
      const context = await browser.newContext();
      await context.addInitScript(() => {
        // Inspect the durable cache independently of the app, including older
        // installations whose untouched slots still live in the original map.
        globalThis.testStoredPictures = (key) => {
          const legacy = localStorage.getItem(key);
          const pictures = JSON.parse(legacy) ?? {};
          let present = legacy !== null;
          for (let slot = 1; slot <= 9; slot++) {
            const raw = localStorage.getItem(`${key}:slot:${slot}`);
            if (raw === null) continue;
            present = true;
            const entry = JSON.parse(raw);
            if (entry) pictures[slot] = entry;
            else delete pictures[slot];
          }
          return present ? JSON.stringify(pictures) : null;
        };
      });
      let timeout;
      try {
        const page = await context.newPage();
        page.setDefaultTimeout(caseTimeoutMs);
        await page.goto(`http://127.0.0.1:${server.address().port}/`);
        let deadline = performance.now() + caseTimeoutMs;
        let nativeMs = 0;
        let phase = '';
        let expire;
        const arm = () => {
          clearTimeout(timeout);
          timeout = setTimeout(
            () =>
              expire(
                new Error(
                  `test timed out${phase ? ` during ${phase}` : ''}${nativeMs ? ` (native phases used ${Math.round(nativeMs)} of ${NATIVE_BUDGET_MS} ms)` : ''}`,
                ),
              ),
            Math.max(0, deadline - performance.now()),
          );
        };
        // While the work runs, the case may overrun by the unused native
        // budget; afterwards it keeps only the time the work took.
        page.nativePhase = async (label, work) => {
          const allowance = NATIVE_BUDGET_MS - nativeMs;
          const start = performance.now();
          phase = label;
          deadline += allowance;
          arm();
          try {
            return await work();
          } finally {
            phase = '';
            const spent = Math.min(performance.now() - start, allowance);
            nativeMs += spent;
            deadline -= allowance - spent;
            arm();
          }
        };
        await Promise.race([
          test(page),
          new Promise((_, reject) => {
            expire = reject;
            arm();
          }),
        ]);
        console.log(`PASS ${name}`);
      } catch (error) {
        failed++;
        console.error(`FAIL ${name}: ${error.message}`);
      } finally {
        clearTimeout(timeout);
        await context.close();
      }
    }
    console.log(`Passed ${selected.length - failed}, failed ${failed}.`);
    if (failed) process.exitCode = 1;
  } finally {
    await browser?.close();
    await new Promise((resolve) => server.close(resolve));
  }
}
