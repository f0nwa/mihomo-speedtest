// Изолированный файловый менеджер. Все запросы остаются внутри страницы.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');
const web = name => path.join(__dirname, '../web', name);
const read = name => fs.readFileSync(web(name), 'utf8');
const files = read('stats_app_files.js').replace(/^import .*$/m, '').replace(/export function/g, 'function');
const el = read('stats_app_core.js').match(/function el\([\s\S]*?\n}/)[0];

async function check(browser, width) {
  const p = await browser.newPage({viewport:{width,height:760}});
  p.setDefaultTimeout(2500);
  const errors = [];
  p.on('pageerror', e => errors.push(e.message));
  await p.setContent('<main class="wrap" id="app"></main>');
  await p.addStyleTag({path:web('stats_style.css')});
  await p.evaluate(() => {
    window.app = document.querySelector('main');
    window.clearApp = () => app.replaceChildren();
    window.viewGuard = () => () => true;
    window.session = {auth:null};
    window.requests = [];
    window.fetchJson = async (url, options) => {
      const u = new URL(url, 'https://example.invalid');
      const path = u.searchParams.get('path');
      const file = {name:'config.yaml', type:'file', size:1500, mtime:123};
      requests.push([u.pathname,options && options.body]);
      switch (u.pathname) {
        case '/api/fm/list': return {path, entries:[
          {name:'dev', type:'dir'}, file, {...file,name:'<example>' + 'x'.repeat(70)},
          {name:'console',type:'other'}]};
        case '/api/fm/tree': return {dirs:['dev']};
        case '/api/fm/read': return {...file,content:'test'};
        case '/api/fm/find': return {path,results:[{...file,path:'/dev/config.yaml'}]};
        case '/api/fm/rename': return {};
        default: throw Error(u.pathname);
      }
    };
  });
  await p.addScriptTag({content:el+'\n'+files+'\nrenderFiles();'});
  const by = name => p.getByRole('button',{name,exact:true});
  const fits = () => p.evaluate(() => document.documentElement.scrollWidth <= innerWidth &&
    [...document.querySelectorAll('.fm-col,.fm-row,.fm-location,.fm-sheet,.fm-rows')].every(e => e.scrollWidth<=e.clientWidth));
  await p.waitForSelector('.fm-row');
  assert(await fits(), 'Переполнение ' + width);
  assert.equal(await p.locator('.fm-drop').isVisible(), width > 900);
  assert.equal(await p.locator('.fm-rdel:visible').count(), width > 900 ? 4 : 0);
  if (width <= 900) {
    await by('dev').click();
    await by('Дерево каталогов').click();
    await by('← К списку').click();
    await by('На уровень выше').click();
    await by('Добавить').click();
    assert(await by('Новая папка').isVisible());
    const chooser = p.waitForEvent('filechooser');
    await by('Загрузить').click();
    assert((await chooser).isMultiple());
    const q = p.locator('.fm-find input');
    await q.fill('*.yaml');
    assert.equal(await p.locator('.fm-row:visible').count(),1);
    await by('Действия config.yaml').click();
    assert.equal(await p.locator('dialog a').getAttribute('download'),'config.yaml');
    p.once('dialog', d => d.dismiss());
    await by('Удалить…').click();
    assert(!await p.evaluate(() => requests.some(r=>r[0]==='/api/fm/delete')));
    await by('Фильтры и сортировка').click();
    assert(await fits());
    await p.locator('dialog select').first().selectOption('deep');
    await p.locator('dialog select').last().selectOption('size');
    await p.locator('dialog input').check();
    await by('Применить').click();
    await p.waitForSelector('.fm-rpath');
    await by('Действия config.yaml').click();
    p.once('dialog', d => d.accept('/dev/new.yaml'));
    await by('Переименовать').click();
    assert.deepEqual(await p.evaluate(()=>JSON.parse(requests.find(r=>r[0]==='/api/fm/rename')[1])),
      {src:'/dev/config.yaml',dst:'/dev/new.yaml'});
    assert.equal(await p.evaluate(()=>requests.filter(r=>r[0]==='/api/fm/find').length),2);
    await q.fill('');
    await p.locator('.fm-rmain').filter({hasText:'config.yaml'}).first().click();
    await by('Действия config.yaml').click();
    assert(await fits());
    await p.keyboard.press('Escape');
    await by('← Список').click();
  } else {
    assert.equal(await p.locator('.fm-col:visible').count(),3);
    assert.equal(await p.locator('.fm-mobile:visible').count(),0);
  }
  assert.deepEqual(errors,[]);
  await p.close();
}
(async () => {
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH});
  try {
    for(const width of [320,360,375,393,430,760,900,901,1366]) await check(browser,width);
    console.log('OK test_files_mobile');
  } finally { await browser.close(); }
})().catch(e=>{console.error(e);process.exitCode=1;});
