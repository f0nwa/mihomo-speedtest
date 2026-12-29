// Браузерный тест без роутера. Требует Playwright и Chromium.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');

async function check(browser, width) {
  const p = await browser.newPage({ viewport: { width, height: 850 } });
  p.setDefaultTimeout(2500);
  const calls = [], errors = [];
  p.on('pageerror', e => errors.push(e.message));
  const summary = '/api/v1/monitoring/summary';
  const status = { running: true, state: 'ok', last_success_ts: Date.now()/1000,
    data_age_s: 10, rss_kib: 36864, max_rss_kib: 49152 };
  const data = {
    '/api/auth/status': { mode: 'authenticated' },
    '/api/auth/login': { mode: 'authenticated' },
    '/api/stats': { runs: {count: 128, series: []}, node_stability: [],
      last_run: {iso: '2026-12-29 21:05:00', channel_bytes: 39000000, threshold_bytes: 19500000,
        alive: 241, total: 250, winners: 12, status: 'ok'} },
    [summary]: {status, nodes: [{last_ok:true}, {last_ok:false}, {last_ok:null}],
      services: [{status:'direct'}, {status:'ok'}, {status:'fail',group:'YouTube',route:'NL-02'}],
      radar_enabled:true, radar_new_count:2, incidents:[{}, {resolved_at_s:1}]},
    '/api/updates/status': {last_check:{ok:true, plan:{files:[]}}}
  };
  let fail, release;
  await p.route('**/*',async route => {
    const url = new URL(route.request().url()), key = url.pathname;
    if (url.origin !== 'http://panel.invalid') { errors.push('external'); return route.abort(); }
    if (key.startsWith('/api/')) {
      calls.push(key);
      if (key === fail) return route.fulfill({status:503,json:{}});
      if (key === summary && release === true) await new Promise(resolve => { release = resolve; });
      return route.fulfill({json:data[key] || {}});
    }
    const file = /^\/(app[-a-z_]*\.js|style\.css)$/.test(key)
      ? 'stats_' + key.slice(1).replaceAll('-','_') : 'stats_index.html';
    return route.fulfill({path:path.join(__dirname,'../web',file)});
  });
  const nav = key => p.click('#mainNav [data-section="'+key+'"]');
  const text = async (selector, re) => {
    await p.waitForFunction(([s,r])=>new RegExp(r).test(document.querySelector(s)?.innerText || ''),[selector,re]);
  };
  await p.addInitScript(() => {
    const now = Date.now;
    window.offset = 0;
    Date.now = () => now() + window.offset;
  });
  await p.goto('http://panel.invalid/');
  await text('#app','YouTube');
  await text('#app','312');
  await text('#app','Актуально');
  assert.equal(await p.locator('#mainNav [aria-current]').innerText(),'Активность');
  assert.equal(await p.locator('#subNav').isVisible(),false);
  await text('#app a[href="/monitoring/nodes"]','1 */ *3');
  await text('#app a[href="/monitoring/services"]','1 */ *2');
  await text('#app','241 */ *250');
  assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  assert(!calls.includes('/api/run') && !calls.includes('/api/node-providers'));
  await p.click('#app a[href="/stats"]');
  await p.waitForSelector('.run-bar');
  assert.equal(await p.locator('#app .kpi,.mon-stats-bar').count(),0);
  await p.click('.brand');
  await text('#app','YouTube');
  await nav('monitoring');
  await p.waitForSelector('.mon-overview');
  assert.equal(await p.locator('#app .kpi').count(),0);
  await p.goBack();
  await text('#app','312');
  assert.equal(calls.filter(c=>c===summary).length,1);
  assert.equal(calls.filter(c=>c==='/api/stats').length,1);
  assert(!calls.includes('/api/v1/monitoring/status'));
  const visibility = hidden => p.evaluate(value => {
    Object.defineProperty(document,'hidden',{configurable:true,value});
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
  await visibility(true);
  await p.evaluate(()=>window.offset+=16000);
  data[summary].radar_new_count=7;
  await visibility(false);
  await text('#app a[href="/monitoring/radar"]','7');
  assert.equal(calls.filter(c=>c===summary).length,2);
  assert.equal(calls.filter(c=>c==='/api/stats').length,1);
  await p.goto('http://panel.invalid/stats');
  await p.waitForSelector('.run-bar');
  await nav('activity');
  status.stale=true;
  await p.reload();
  await text('#app','устарел');
  await text('#app','312');
  assert(!/YouTube|штатно/.test(await p.innerText('#app')));
  status.stale=false;
  status.memory_guard_active=true;
  status.memory_consecutive_skips=3;
  await p.reload();
  await text('#app','Пропущено опросов подряд: 3');
  await text('#app','36 / 48');
  status.memory_guard_active=false;
  const saved=data['/api/stats'];
  data['/api/stats']={};
  status.running=false;
  await p.reload();
  await text('#app','Замеров пока нет');
  await text('#app','Выключен');
  assert(!/YouTube|штатно/.test(await p.innerText('#app')));
  status.running=true;
  data['/api/stats']=saved;
  fail=summary;
  await p.reload();
  await text('#app','Повторить');
  await text('#app','312');
  fail=null;
  await p.getByText('Повторить').first().click();
  await text('#app','YouTube');
  fail='/api/stats';
  await p.reload();
  await text('#app','YouTube');
  await text('#app','Повторить');
  fail=null;
  release=true;
  await p.reload();
  await text('#app','312');
  await nav('stats');
  await p.waitForSelector('.run-bar');
  release();
  await p.waitForLoadState('networkidle');
  assert(await p.locator('.run-bar').isVisible());
  data['/api/auth/status']={mode:'login'};
  await p.reload();
  await p.fill('[name=login_username]','tester');
  await p.fill('[name=login_password]','local-example');
  await p.locator('form button[type=submit]').click();
  await text('#app','YouTube');
  assert.equal(new URL(p.url()).pathname,'/');
  assert.deepEqual(errors,[]);
  await p.close();
  console.log('OK activity',width);
}
(async()=>{
  const b=await chromium.launch({executablePath:process.env.CHROMIUM_PATH});
  try { for (const width of [1366,390,320]) await check(b,width); }
  finally { await b.close(); }
})().catch(e=>{console.error(e); process.exitCode=1;});
