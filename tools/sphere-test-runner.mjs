// Run offline browser cases against an ephemeral loopback server.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';

export async function runSphereTests(cases, timeoutMs = 10000) {
  const moduleSource =
    (await readFile(new URL('../web/sphere.js', import.meta.url), 'utf8')) +
    '\nexport { saves as testPendingSaves };\n';
  const server = createServer((req, res) => {
    // Q840: native fetch resolves at headers, but JSON cannot finish. Only the
    // partial-body cases let this request through the page's offline routes.
    if (req.url === '/A/api/aim' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.flushHeaders();
      res.write('{"pan":');
      return; // Deliberately never end; the page must abort the body read.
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
      server.listen(0, '127.0.0.1', resolve);
    });
    browser = await chromium.launch();
    let failed = 0;
    for (const [name, test, caseTimeoutMs = timeoutMs] of cases) {
      if (
        process.env.SPHERE_TEST_FILTER &&
        !name.includes(process.env.SPHERE_TEST_FILTER)
      )
        continue;
      // GJ_ONLY=text runs only the cases whose names contain it.
      if (process.env.GJ_ONLY && !name.includes(process.env.GJ_ONLY)) continue;
      const context = await browser.newContext();
      let timeout;
      try {
        const page = await context.newPage();
        page.setDefaultTimeout(caseTimeoutMs);
        await page.goto(`http://127.0.0.1:${server.address().port}/`);
        await Promise.race([
          test(page),
          new Promise((_, reject) => {
            timeout = setTimeout(
              () => reject(new Error('test timed out')),
              caseTimeoutMs,
            );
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
    if (failed) process.exitCode = 1;
  } finally {
    await browser?.close();
    await new Promise((resolve) => server.close(resolve));
  }
}
