// Проверка навигации без роутера. Нужны Playwright и Chromium.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = file => fs.readFileSync(path.join(__dirname, '../web', file), 'utf8');
const modules = read('stats_app_constructor_modules.js');
const layout = modules.match(/export (function createLayout\([\s\S]*?\n})/)[1];
const el = read('stats_app_core.js').match(/function el\([\s\S]*?\n}/)[0];
const entries = [...(modules + read('stats_app_constructor.js')).matchAll(/layout\.add\((\d+), '([^']+)'/g)]
  .map(m => [Number(m[1]), m[2]]);

async function check(browser, width) {
  const page = await browser.newPage({ viewport: { width, height: 670 } });
  await page.setContent('<style>:root{--nav-h:100px}</style><div style="height:240px"></div><main class="wrap"></main>');
  await page.addStyleTag({path:path.join(__dirname,'../web/stats_style.css')});
  await page.addScriptTag({content:el + '\n' + layout});
  await page.evaluate(entries => {
    const layout = createLayout(1);
    for (const [id, title] of entries) {
      const block = layout.add(id, title);
      block.summary('Длинная сводка модуля');
      block.changed(id === 1);
      block.body.innerHTML = '<input value="черновик">';
      if (id !== 2) block.body.style.height = '2400px';
    }
    document.querySelector('main').append(layout.root);
  }, entries);
  const buttons = page.locator('.cx-nitem');
  assert.equal(await buttons.count(), 8);
  const mobile = width <= 940;
  const rows = await buttons.evaluateAll(bs => new Set(bs.map(b => b.offsetTop)).size);
  assert.equal(rows, mobile ? 2 : 8, 'Ряды при ширине ' + width);
  assert.equal(await buttons.nth(1).locator('.cx-bchg').isVisible(), true);
  assert.equal(await buttons.nth(1).locator('.cx-bsum').isVisible(), !mobile);
  if (mobile) {
    const pane = await page.locator('.cx-pane').boundingBox();
    for (const start of [0, 4]) {
      const left = await buttons.nth(start).boundingBox();
      const right = await buttons.nth(start + 3).boundingBox();
      assert.equal(left.x, pane.x, 'Левый край при ширине ' + width);
      assert.equal(right.x + right.width, pane.x + pane.width, 'Правый край при ширине ' + width);
    }
    // Клик по видимой кнопке без автоматической прокрутки локатора Playwright.
    async function click(index) {
      const box = await buttons.nth(index).boundingBox();
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    }
    assert.deepEqual(await buttons.evaluateAll(bs => bs.map(b => b.querySelector('.cx-btitle').innerText)),
      ['Устройство','Подписки','Прокси','Сервисы','Домены','Исключения','Группы','Правила']);
    assert(await page.locator('.cx-nav').evaluate(nav => nav.scrollWidth <= nav.clientWidth &&
      [...nav.children].every(b => b.offsetHeight >= 44 && b.scrollWidth <= b.clientWidth &&
        b.querySelector('.cx-btitle').offsetHeight < 24)));
    await page.locator('input:visible').fill('новое имя');
    await page.evaluate(() => window.scrollTo(0, 970));
    assert.equal((await page.locator('.cx-nav').boundingBox()).y, 100);
    await click(3);
    await page.evaluate(() => window.scrollTo(0, 620));
    await click(2);
    await click(1);
    assert.equal(await page.evaluate(() => window.scrollY), 970);
    assert.equal(await page.locator('input:visible').inputValue(), 'новое имя');
    await click(3);
    assert.equal(await page.evaluate(() => window.scrollY), 620);
  }
  await page.close();
}

(async () => {
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH});
  try {
    for (const width of [320, 359, 360, 375, 393, 430, 760, 940, 941, 1366]) await check(browser, width);
    console.log('OK test_constructor_navigation');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
