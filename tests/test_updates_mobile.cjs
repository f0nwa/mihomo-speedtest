// Проверка UI с локальными ответами API. Запросы не выходят из браузера.
const {chromium} = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const web = file => fs.readFileSync(path.join(__dirname, '../web', file), 'utf8');
const stubs = {
  'app-stats.js':'export function stopProgressPolling(){}',
  'app-log.js':'export function stopLogPolling(){}',
  'app-config.js':'export function requestTemplateMigration(){}',
  'app-monitoring.js':'export function describeState(){} export function memoryCard(){} export function snapshotAge(){}'
};
const components = {components:{checked_at:'2026-12-31 12:17:05',items:{
  mihomo:{installed:'v1.19.34',latest:'v1.19.36',available:true,channel:'stable',can_apply:true},
  zashboard:{installed:'v3.30.0',latest:'v3.30.0'},
  xkeen:{installed:'2.1',latest:'2.2',available:true,can_apply:false}
}}};
function plan(n) {
  return {release_tag:'1.17.'+n,release_version:String(n),files:[{state:'changed'}]};
}
async function test(browser) {
  const p=await browser.newPage();
  p.setDefaultTimeout(3500);
  const errors=[],posts=[];
  p.on('pageerror',e=>errors.push(e.message));
  let scenario,job,last;
  const id='a'.repeat(64);
  await p.route('**/*', async route=>{
    const req=route.request(),url=new URL(req.url()),file=url.pathname.slice(1);
    if(file==='updates')return route.fulfill({contentType:'text/html',body:'<meta charset="utf-8"><link rel="stylesheet" href="/style.css"><div class="nav-shell"></div><main id="app" class="wrap"></main><script type="module">import {renderUpdates} from "/app-updates.js";renderUpdates()</script>'});
    if(file==='style.css')return route.fulfill({contentType:'text/css',body:web('stats_style.css')});
    if(/^app-[a-z]+\.js$/.test(file))return route.fulfill({contentType:'text/javascript',body:stubs[file]||web('stats_'+file.replace('-','_'))});
    if(req.method()==='POST')posts.push([file,req.postData()]);
    const send=json=>route.fulfill({json});
    switch(file){
      case 'api/settings':return send({values:{update_channel:'dev',update_check_hours:'6'}});
      case 'api/components/status':return send(components);
      case 'api/updates/status':return send({installed_tag:'1.17.142',last_check:last,job,config_schema:{applied:17,available:17,template:true}});
      case 'api/updates/check':
        last=scenario==='error'?{ok:false,error:'Нет связи'}:{ok:true,checked_at:'2026-12-31 17:08:15',plan:plan(scenario==='newer'||scenario==='changed'&&posts.length>2?144:143)};
        if(scenario==='current')last.plan.files=[];
        return send(last);
      case 'api/updates/prepare':
        job={state:'done',action:'prepare',plan_id:id,config_diff:null,plan:{...plan(scenario==='changed'?144:143),prepared:true,plan_id:id,
          overwrite_required:scenario==='local',config_migration:{confirmation_required:scenario==='config'}}};
        return send({started:true});
      case 'api/updates/discard':job=null;return send({ok:true});
      case 'api/updates/apply':job={action:'apply',state:'running'};return send({started:true});
      default:errors.push(file);return route.abort();
    }
  });
  const button=p.locator('.upd-primary');
  async function reset(name) {
    scenario=name;job=null;posts.length=0;
    last=name==='empty'?null:{ok:true,checked_at:'2026-12-31 17:08:15',plan:plan(143)};
    await p.goto('http://panel.invalid/updates');
    await p.waitForSelector('.upd-part');
  }
  await reset('ready');
  for(const width of [320,360,375,393,430,768,1024,1366]){
    await p.setViewportSize({width,height:800});
    assert(await p.evaluate(()=>{
      const actions=[...document.querySelectorAll('.upd-part>:last-child')];
      return actions.length===4 && new Set(actions.map(e=>{
        const r=e.getBoundingClientRect();return [r.left,r.width,r.height].join();
      })).size===1 && document.documentElement.scrollWidth<=innerWidth &&
        actions.every(e=>e.clientWidth>=e.scrollWidth&&e.offsetHeight>=44);
    }), 'Геометрия при ширине '+width);
    if(width===393&&process.env.UPDATE_SCREENSHOT)await p.screenshot({path:process.env.UPDATE_SCREENSHOT});
  }
  assert.equal(await p.locator('.upd-line h2').innerText(),'Панель 1.17.142');
  await p.click('.upd-again');
  await p.waitForSelector('.upd-primary:enabled');
  assert.deepEqual(posts.map(x=>x[0]),['api/updates/check']);
  for(const name of ['empty','newer','error','current','changed','local','config','ready']){
    await reset(name);
    await button.click();
    if(['local','config'].includes(name)){
      await p.getByText('Обновить принудительно').waitFor();
      assert.equal(posts.length,2);
      if(name==='local'){
        await p.getByText('Отмена',{exact:true}).click();
        await button.waitFor();
        assert.equal(posts[2][0],'api/updates/discard');
        continue;
      }
      await p.getByText('Обновить принудительно').click();
    }
    if(name==='ready'||name==='config'){
      await p.waitForSelector('.update-console');
      await p.getByText('Применение обновления',{exact:true}).waitFor();
      assert.deepEqual(posts.map(x=>x[0]),['api/updates/check','api/updates/prepare','api/updates/apply']);
      assert.equal(posts[2][1],'plan_id='+id+(name==='config'?'&confirm_config=1':''));
    }else{
      await p.locator('.upd-primary:enabled').waitFor();
      assert.equal(await button.innerText(),{empty:'Обновить до 1.17.143',newer:'Обновить до 1.17.144',error:'Повторить проверку',current:'Проверить обновления',changed:'Обновить до 1.17.144'}[name]);
      assert.deepEqual(posts.map(x=>x[0]),name==='changed'?['api/updates/check','api/updates/prepare','api/updates/discard','api/updates/check']:['api/updates/check']);
    }
  }
  assert.deepEqual(errors,[]);
  console.log('OK test_updates_mobile');
}
(async()=>{
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH});
  try {await test(browser);}finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
