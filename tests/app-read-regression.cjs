const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'..','app.js'),'utf8')
  .replace(/import\s*\{[^}]*\}\s*from\s*"[^"]+";\s*/g,'')
  .replace(/\ninit\(\)\.catch\([\s\S]*$/,'');
const snapshot=(data=[],metadata={fromCache:false,hasPendingWrites:false})=>({metadata,docs:data.map((d,i)=>({id:d.id||String(i),data:()=>d}))});
async function flush(){for(let i=0;i<20;i++) await Promise.resolve();}
function fixture(){
  const nodes=new Map(), watches=[], reads=[],events=[];
  const node=id=>{if(!nodes.has(id))nodes.set(id,{open:false,value:'',innerHTML:'',textContent:'',disabled:false,showModal(){this.open=true;},close(){this.open=false;}});return nodes.get(id);};
  let paused=false,admin=true,reader=async()=>snapshot();
  const window={PLANNING_POKER_CONFIG:{},history:{state:null,replaceState(){}},location:{hash:'',href:'https://example.test/'},dispatchEvent:e=>events.push(e.type)};
  const document={hidden:false,getElementById:node};
  const context=vm.createContext({window,document,URL,URLSearchParams,Date,console:{warn(){},log(){},error(){},debug(){}},
    CustomEvent:class{constructor(type,opts){this.type=type;this.detail=opts?.detail;}},
    localStorage:{getItem:()=>null,setItem(){}},
    createFirestoreOps:()=>({query:(ref,...filters)=>({ref,filters}),onSnapshot:(ref,...args)=>{const w={ref,next:args.at(-2),error:args.at(-1),closed:false};watches.push(w);return()=>{w.closed=true;};},
      getDocs:async ref=>{reads.push(ref);return reader(ref);},
      getDoc:async ref=>{reads.push(ref);return {exists:()=>false};}}),
    configureFirestoreGuard(){},quotaPaused:()=>paused,
    collection:(_db,...parts)=>parts,doc:(_db,...parts)=>parts,where:(...args)=>args,
    setTimeout,clearTimeout,queueMicrotask
  });
  vm.runInContext(source,context);
  context.getAdmin=()=>admin;
  const run=s=>vm.runInContext(s,context);
  run(`currentUser={uid:'u',email:'u@example.com'};db={};state.teamId='t';state.sessionId='s';
    renderIssues=()=>{};renderIssue=()=>{};renderRoundHistory=()=>{};renderMembers=()=>{};
    renderAvailableUsers=()=>{};renderTeamControls=()=>{};renderIssueAudit=()=>{};
    syncCurrentTaskLink=()=>{};show=()=>{};setFormMessage=()=>{};handleError=()=>{};isAdmin=getAdmin;`);
  return{run,node,watches,reads,events,document,setPaused:v=>paused=v,setAdmin:v=>admin=v,setReader:f=>reader=f};
}
test('app: directory only while admin opens members dialog, then stops; stale callback ignored',()=>{
  const f=fixture();f.run('startUsersDirectoryListener()');assert.equal(f.watches.length,0);
  f.setAdmin(false);f.run('openMembersDialog()');assert.equal(f.watches.length,0);
  f.setAdmin(true);f.run('startUsersDirectoryListener();startUsersDirectoryListener()');assert.equal(f.watches.length,1);
  f.watches[0].next(snapshot([{id:'u2',email:'u2@example.com'}]));assert.equal(f.run('state.directoryUsers.length'),1);
  f.run('stopUsersDirectoryListener()');assert.equal(f.watches[0].closed,true);
  f.watches[0].next(snapshot([{id:'late',email:'x@example.com'}]));assert.equal(f.run('state.directoryUsers.length'),0);
});
test('app: audit does not subscribe until its dialog is open, context cleanup stops it',()=>{
  const f=fixture();f.run('startIssueAuditListener()');assert.equal(f.watches.length,0);
  f.run('openIssueAuditDialog();startIssueAuditListener()');assert.equal(f.watches.length,1);
  f.watches[0].next(snapshot([{id:'a',action:'created'}]));assert.equal(f.run('state.issueAudit.length'),1);
  f.run('clearIssueListener()');assert.ok(f.watches[0].closed);assert.equal(f.run('state.issueAudit.length'),0);
});
test('app: pending uses history only; changing to voting creates live vote watchers; same click is stable',()=>{
  const f=fixture();f.run("state.issues=[{id:'i',status:'pending',currentRound:1}];selectIssue('i')");
  assert.equal(f.watches.length,1);assert.equal(f.watches[0].ref.at(-1),'rounds');
  f.run("for(let i=0;i<100;i++)selectIssue('i')");assert.equal(f.watches.length,1);
  f.run("state.issue.status='voting';selectIssue('i')");assert.equal(f.watches.length,4);assert.ok(f.watches[0].closed);
  assert.deepEqual(f.watches.slice(1).map(w=>(w.ref.ref||w.ref).at(-1)),['votes','vote_status','rounds']);
  f.run("state.issue.status='revealed';selectIssue('i')");assert.equal(f.watches.length,8);
  assert.ok(f.watches.slice(1,4).every(w=>w.closed));
  assert.equal(f.watches.at(-1).ref.ref.at(-1),'votes');
});
test('app: manual estimate preserves archived round watch, avoids current voting reads',()=>{
  const f=fixture();f.run("state.issues=[{id:'manual',status:'estimated',estimateMethod:'manual',currentRound:1}];selectIssue('manual')");
  assert.equal(f.watches.length,1);assert.equal(f.watches[0].ref.at(-1),'rounds');
});
test('app: optimistic write waits for confirmed issue status before voting subscription',()=>{
  const f=fixture();f.run("state.issues=[{id:'i',status:'revealed',currentRound:1,_hasPendingWrites:true}];selectIssue('i')");
  assert.equal(f.watches.length,0);f.run("state.issue._hasPendingWrites=false;selectIssue('i')");assert.equal(f.watches.length,4);
});
test('app: no history queries for empty session or hidden tab; repeat requests share in-flight reads',async()=>{
  const f=fixture();f.run("state.sessions=[{id:'s'},{id:'old'}];state.issues=[]");
  await f.run('refreshGitlabIssueHistory()');assert.equal(f.reads.length,0);
  f.run("state.issues=[{id:'i',gitlabUrl:'https://git.example/issues/1'}]");f.document.hidden=true;
  await f.run('refreshGitlabIssueHistory()');assert.equal(f.reads.length,0);
  f.document.hidden=false;let finish;f.setReader(()=>new Promise(r=>finish=r));
  const a=f.run('refreshGitlabIssueHistory()'),b=f.run('refreshGitlabIssueHistory()');await flush();assert.equal(f.reads.length,1);
  finish(snapshot([{id:'old-issue',gitlabUrl:'https://git.example/issues/1'}]));await Promise.all([a,b]);
  assert.equal(f.run("cachedSessionIssues('t','old').length"),1);
  await f.run('refreshGitlabIssueHistory()');assert.equal(f.reads.length,1);
});
test('app: pending history response cannot cross user/team generation',async()=>{
  const f=fixture();f.run("state.sessions=[{id:'s'},{id:'old'}];state.issues=[{id:'i',gitlabUrl:'https://git.example/issues/1'}]");
  let finish;f.setReader(()=>new Promise(r=>finish=r));const a=f.run('refreshGitlabIssueHistory()');await flush();
  f.run("currentUser={uid:'other'};state.teamId='other';gitlabHistoryRequestId++;historyReadsInFlight.clear();sessionIssuesCache.clear()");
  finish(snapshot([{id:'old-issue'}]));await a;
  assert.equal(f.run('sessionIssuesCache.size'),0);
});
test('app: archived modern votes not read again; legacy missing rounds still loaded',async()=>{
  const f=fixture();
  f.run("state.issues=[{id:'i',status:'voting',currentRound:4}];selectIssue('i')");
  f.setReader(async()=>snapshot([{id:'legacy',round:2,userId:'u',value:3}]));
  f.watches[2].next(snapshot([{round:1,voteCount:1,votes:[{userId:'u',value:2}]},{round:3,estimateMethod:'manual',votes:[],voteCount:0}]));
  await flush();assert.equal(f.reads.length,1);assert.equal(f.reads[0].filters[0][2],2);
  assert.equal(f.run('state.historicalVotes[0].value'),3);
  f.watches[2].next(snapshot([{round:1,voteCount:1,votes:[{userId:'u',value:2}]},{round:3,estimateMethod:'manual'}]));
  await flush();assert.equal(f.reads.length,1);
});
test('app: no optional vote lookups in hidden tabs or quota pause',async()=>{
  const f=fixture();f.run("state.issues=[{id:'i',status:'voting',currentRound:1}]");
  f.document.hidden=true;await f.run('loadMyCurrentVotesForActiveIssues()');assert.equal(f.reads.length,0);
  f.document.hidden=false;f.setPaused(true);await f.run('loadMyCurrentVotesForActiveIssues()');assert.equal(f.reads.length,0);
});

test('app: historical cache TTL refreshes stale entries without duplicating fresh ones',async()=>{
  const f=fixture();
  f.run("state.sessions=[{id:'s'},{id:'old'}];state.issues=[{id:'i',gitlabUrl:'https://git.example/issues/1'}];cacheSessionIssues('t','old',[{id:'cached'}])");
  await f.run('refreshGitlabIssueHistory()');assert.equal(f.reads.length,0);
  f.run("sessionIssuesCacheTime.set('t:old',Date.now()-HISTORY_CACHE_TTL-1)");
  f.setReader(async()=>snapshot([{id:'updated'}]));
  await f.run('refreshGitlabIssueHistory()');assert.equal(f.reads.length,1);
  assert.equal(f.run("cachedSessionIssues('t','old')[0].id"),'updated');
});
