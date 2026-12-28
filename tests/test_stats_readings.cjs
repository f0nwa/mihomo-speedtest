// В памяти остаются только снимки текущей сессии. Запросы, пережившие
// команду или выход, не должны подменить более свежий ответ.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const queue = [];
const context = vm.createContext({
  Headers, document: {getElementById:()=>null},
  fetch: (url, opts) => new Promise(resolve => queue.push({url, opts, resolve}))
});
vm.runInContext(fs.readFileSync(path.join(__dirname, '../web/stats_app_core.js'),'utf8')
  .replace(/^export /gm,''),context);

async function main() {
  const endpoint = '/api/stats';
  const read = () => context.fetchReading(endpoint);
  context.session.auth = {csrf:'first'};
  const before = read();
  assert.equal(read(),before);
  assert.equal(queue.length,1);
  const old = queue.shift();
  context.invalidateStats();
  const after = read();
  assert.notEqual(after,before);
  old.resolve(Response.json({version:1}));
  await before;
  assert.equal(read(),after);
  queue.shift().resolve(Response.json({version:2}));
  assert.equal((await after).version,2);
  assert.equal(context.pendingReads.size,0);

  const invalid = read();
  queue.shift().resolve(new Response('<html>'));
  await assert.rejects(invalid,SyntaxError);
  assert.equal(context.pendingReads.size,0);

  const snapshot = context.readings;
  const post = context.fetchJson('/api/settings',{method:'POST'});
  const save = queue.shift();
  assert.equal(save.opts.headers.get('X-CSRF-Token'),'first');
  save.resolve(Response.json({ok:true}));
  await post;
  assert.notEqual(context.readings,snapshot);
  const previous = read();
  context.session.auth = {csrf:'second'};
  context.resetReadings();
  queue.shift().resolve(Response.json({}, {status:401}));
  await assert.rejects(previous,/Сессия изменилась/);
  assert.equal(context.session.auth.csrf,'second');
  assert.equal(queue.length,0);
  console.log('test_stats_readings: OK');
}
main().catch(error=>{console.error(error);process.exitCode=1});
