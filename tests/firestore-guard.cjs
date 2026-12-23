const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const src = fs.readFileSync(path.join(__dirname,'..','firestore-guard.js'),'utf8')
  .replace(/import\s*\{[^}]*\}\s*from\s*"[^"]+";\s*/g,'')
  .replace(/export function/g,'function');
const quota = {code:'resource-exhausted',message:'Quota exceeded'};
const ref = {path:'teams/SECRET-ID/sessions/SECRET-SESSION/issues/SECRET-ISSUE'};
const snap = {metadata:{fromCache:false},docs:[{},{}],docChanges:()=>[{}]};
const storageKey = 'teamPoker.firestoreQuota.v2:p:(default)';
async function flush() { for(let i=0;i<20;i++) await Promise.resolve(); }
function fixture(shared = new Map(), options = {}) {
  const started = options.now ?? 100000000;
  const clock={now:started}, timers=new Map(), listeners=new Map(), watches=[], reads=[], writes=[], toggles=[], events=[];
  let sequence=0, readError=null;
  const banner={};
  const window={PLANNING_POKER_CONFIG:{firebaseConfig:{projectId:'p'}},
    addEventListener:(name,fn)=>listeners.set(name,fn),
    dispatchEvent:event=>events.push(event.type)};
  const read=async r=>{reads.push(r);if(readError)throw readError;return snap;};
  const write=async (...args)=>{writes.push(args);};
  const context=vm.createContext({
    window,document:{getElementById:()=>banner,addEventListener(){}},
    localStorage:{getItem:k=>{if(options.noStorage)throw Error('disabled');return shared.get(k)||null;},
      setItem:(k,v)=>{if(options.noStorage)throw Error('disabled');shared.set(k,v);}},
    console:{warn(){},log(){},table(){}}, Date:class extends Date{static now(){return clock.now;}},
    CustomEvent:class{constructor(type){this.type=type;}},
    queueMicrotask,
    setTimeout:(fn,delay)=>{const id=++sequence;timers.set(id,{fn,at:clock.now+delay});return id;},
    clearTimeout:id=>timers.delete(id),
    sdkQuery:()=>({type:'query'}),
    sdkOnSnapshot:(r,...args)=>{const wt={r,next:args.at(-2),error:args.at(-1),closed:false};watches.push(wt);return()=>{wt.closed=true;};},
    sdkGetDoc:read,sdkGetDocs:read,sdkGetDocFromServer:read,sdkGetDocsFromServer:read,
    sdkAddDoc:write,sdkSetDoc:write,sdkUpdateDoc:write,sdkDeleteDoc:write,sdkRunTransaction:write,
    sdkWriteBatch:()=>({set(){},update(){},delete(){},commit:write}),
    disableNetwork:async()=>toggles.push('disable'),enableNetwork:async()=>toggles.push('enable')
  });
  vm.runInContext(src,context);
  context.db={};
  const run=s=>vm.runInContext(s,context);
  run('configureFirestoreGuard(db); const app=createFirestoreOps("app"); const calc=createFirestoreOps("calculator");');
  const app=run('app'),calc=run('calc');
  return {app,calc,run,clock,shared,watches,reads,writes,toggles,events,banner,
    diagnostics:()=>window.TeamPokerFirestoreDiagnostics.snapshot(),
    setReadError:e=>readError=e, notify:()=>listeners.get('storage')({key:storageKey}),
    async tick(ms){clock.now+=ms;for(const [id,t] of [...timers])if(t.at<=clock.now){timers.delete(id);t.fn();}await flush();}};
}

test('guard: normal subscriptions and diagnostics redact document identifiers', async()=>{
  const f=fixture(), results=[];
  const unsubscribe=f.app.onSnapshot(f.app.query(ref),{},s=>results.push(s),()=>{});
  f.watches[0].next(snap);
  await f.app.getDocs(f.app.query(ref));
  assert.equal(results.length,1);
  assert.equal(f.diagnostics().logicalActiveListeners,1);
  assert.ok(!JSON.stringify(f.diagnostics()).includes('SECRET'));
  assert.ok(f.diagnostics().counters.some(x=>x.operation.includes('teams/*/sessions/*/issues/*')&&x.serverDocsObserved===2));
  unsubscribe();unsubscribe();
  assert.equal(f.diagnostics().logicalActiveListeners,0);
  assert.equal(f.watches[0].closed,true);
});

test('guard: quota closes all SDK watchers, blocks new reads/writes/batch/transaction, resumes once',async()=>{
  const f=fixture(),seen=[],errors=[];
  f.app.onSnapshot(ref,s=>seen.push(s),e=>errors.push(e));
  const stop=f.calc.onSnapshot(ref,{},s=>seen.push(s),e=>errors.push(e));
  f.watches[0].error(quota);
  await flush();
  assert.deepEqual(f.toggles,['disable']);
  assert.ok(f.watches.every(w=>w.closed));
  assert.equal(f.diagnostics().quota.paused,true);
  assert.equal(f.diagnostics().logicalActiveListeners,2);
  assert.equal(errors.length,0);
  await assert.rejects(f.calc.getDoc(ref),{code:'resource-exhausted'});
  await assert.rejects(f.app.setDoc(ref,{}),{code:'resource-exhausted'});
  await assert.rejects(f.app.writeBatch({}).commit(),{code:'resource-exhausted'});
  await assert.rejects(f.app.runTransaction({},()=>{}),{code:'resource-exhausted'});
  assert.equal(f.reads.length,0); assert.equal(f.writes.length,0);
  stop(); f.app.onSnapshot(ref,()=>{},()=>{});
  f.watches[0].next(snap);assert.equal(seen.length,0);
  assert.equal(f.watches.length,2);
  await f.tick(15*60*1000+1000);
  assert.deepEqual(f.toggles,['disable','enable']);
  assert.equal(f.watches.length,4);
  assert.equal(f.diagnostics().logicalActiveListeners,2);
  assert.equal(f.diagnostics().quota.paused,false);
  assert.ok(f.events.includes('team-poker:firestore-quota-resumed'));
  await f.app.setDoc(ref,{}); assert.equal(f.writes.length,1);
});

test('guard: direct read quota and repeated errors use one 15 min pause, next failure escalates',async()=>{
  const f=fixture();f.setReadError(quota);
  await assert.rejects(f.app.getDoc(ref));
  await flush();
  const first=JSON.parse(f.shared.get(storageKey));
  for(let i=0;i<4;i++)await assert.rejects(f.app.getDocs(ref));
  assert.equal(JSON.parse(f.shared.get(storageKey)).until,first.until);
  assert.equal(f.reads.length,1);
  await f.tick(901000);
  await assert.rejects(f.app.getDoc(ref)); await flush();
  const second=JSON.parse(f.shared.get(storageKey));
  assert.equal(second.strikes,2);assert.equal(second.until-second.at,1800000);
});

test('guard: cross-tab quota and reload honor existing shared pause',async()=>{
  const store=new Map(),a=fixture(store),b=fixture(store);
  b.app.onSnapshot(ref,()=>{},()=>{});
  a.setReadError(quota);await assert.rejects(a.app.getDoc(ref));
  b.notify();await flush();
  assert.equal(b.watches[0].closed,true);
  assert.deepEqual(b.toggles,['disable']);
  const c=fixture(store);c.app.onSnapshot(ref,()=>{},()=>{});await flush();
  assert.equal(c.watches.length,0);assert.deepEqual(c.toggles,['disable']);
  await c.tick(901000);assert.deepEqual(c.toggles,['disable','enable']);assert.equal(c.watches.length,1);
});

test('guard: permission error is not quota, no automatic reattach',async()=>{
  const f=fixture(),errors=[];
  f.app.onSnapshot(ref,()=>{},e=>errors.push(e));
  f.watches[0].error({code:'permission-denied'});await flush();
  assert.equal(errors.length,1);
  assert.equal(f.diagnostics().logicalActiveListeners,0);
  assert.deepEqual(f.toggles,[]);
  await f.tick(901000);assert.equal(f.watches.length,1);
});

test('guard: disabled storage still protects this tab',async()=>{
  const f=fixture(new Map(),{noStorage:true});
  f.app.onSnapshot(ref,()=>{},()=>{});
  f.watches[0].error(quota);await flush();
  assert.equal(f.diagnostics().quota.paused,true);
  await f.tick(901000);assert.equal(f.diagnostics().quota.paused,false);
});

test('guard: delayed storage notification with expired pause leaves live watches untouched',async()=>{
  const f=fixture();f.app.onSnapshot(ref,()=>{},()=>{});
  f.shared.set(storageKey,JSON.stringify({until:f.clock.now-1,at:f.clock.now-901000,strikes:1}));
  f.notify();await flush();
  assert.equal(f.watches[0].closed,false);assert.deepEqual(f.toggles,[]);
});
test('guard: healthy batch commit and ordinary write are delegated unchanged',async()=>{
  const f=fixture(), batch=f.app.writeBatch({});
  assert.equal(batch.set(ref,{a:1}).update(ref,{b:2}).delete(ref),batch);
  await batch.commit();await f.app.setDoc(ref,{c:3});
  assert.equal(f.writes.length,2);
  assert.deepEqual(f.writes[1],[ref,{c:3}]);
});
