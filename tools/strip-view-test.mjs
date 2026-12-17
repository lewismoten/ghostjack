// Offline interaction checks for the strip panel.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import axe from 'axe-core';

const browser = await chromium.launch();
try {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
  });
  await page.route('http://strip.test/**', async (route) => {
    const name = new URL(route.request().url()).pathname.slice(1);
    if (!name)
      return route.fulfill({
        contentType: 'text/html',
        body: '<button id="opener">Open</button><div id="stage" style="width:700px;height:400px"></div>',
      });
    if (!['strips.js', 'limits.js', 'stripView.js'].includes(name))
      return route.abort();
    return route.fulfill({
      contentType: 'text/javascript',
      body: await readFile(new URL(`../web/${name}`, import.meta.url)),
    });
  });
  await page.goto('http://strip.test/');
  await page.addScriptTag({ content: axe.source });
  await page.evaluate(async () => {
    const { createStripView } = await import('/stripView.js');
    const stage = globalThis.document.getElementById('stage');
    globalThis.events = { moves: 0, stagePointers: 0, options: [] };
    globalThis.document.addEventListener('keydown', (e) => {
      if (!e.defaultPrevented && e.key.startsWith('Arrow'))
        globalThis.events.moves++;
    });
    for (const event of ['pointerdown', 'pointermove', 'pointerup'])
      stage.addEventListener(event, () => globalThis.events.stagePointers++);
    const view = createStripView(stage, {
      start: (options) => globalThis.events.options.push(options),
      stop: () => {},
      download: () => {},
      close: () => view.hide(),
    });
    globalThis.document.getElementById('opener').onclick = () => view.show();
  });
  await page.locator('#opener').click();
  const root = page.locator('.stripview');
  await root.press('ArrowRight');
  await root.press('ArrowLeft');
  assert.equal(await page.evaluate(() => globalThis.events.moves), 0);
  const canvas = page.locator('.stripcanvas');
  const box = await canvas.boundingBox();
  await page.mouse.move(box.x + 10, box.y + 10);
  await page.evaluate(() => (globalThis.events.stagePointers = 0));
  await page.mouse.down();
  await page.mouse.move(box.x + 40, box.y + 25);
  await page.mouse.up();
  assert.equal(await page.evaluate(() => globalThis.events.stagePointers), 0);
  const paint = page.getByLabel('Paint and save the sphere in this browser');
  assert.equal(await paint.isChecked(), false);
  await page.getByRole('button', { name: /Start the strip scan/ }).click();
  await paint.check();
  await page.getByRole('button', { name: /Start the strip scan/ }).click();
  assert.deepEqual(
    await page.evaluate(() => globalThis.events.options.map((o) => o.paint)),
    [false, true],
  );
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    for (const theme of ['dark', 'light']) {
      await page.evaluate(
        (t) =>
          globalThis.document.documentElement.setAttribute('data-theme', t),
        theme,
      );
      const violations = await page.evaluate(
        async () =>
          (
            await globalThis.axe.run('.stripview', {
              runOnly: ['label-content-name-mismatch'],
            })
          ).violations,
      );
      assert.deepEqual(violations, []);
    }
  }
  const controls = root.locator('button, input, select');
  const count = await controls.count();
  for (let i = 0; i < count; i++) {
    if (await controls.nth(i).isDisabled()) continue;
    await controls.nth(i).focus();
    await page.keyboard.press('Escape');
    assert.equal(await root.isHidden(), true);
    assert.equal(
      await page.evaluate(() => globalThis.document.activeElement.id),
      'opener',
    );
    await page.locator('#opener').click();
  }
  console.log(
    'PASS viewer arrows, drag, persistence choice, Escape focus, and axe label checks',
  );
} finally {
  await browser.close();
}
