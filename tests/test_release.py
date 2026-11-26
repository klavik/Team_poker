"""Browser regression smoke tests. Real app code/DOM; mocked Firebase I/O.
Run: python tests/test_release.py (requires playwright and Chromium).
"""
from pathlib import Path
import re, os
from playwright.sync_api import sync_playwright
ROOT=Path(__file__).resolve().parents[1]
html=re.sub(r'<script\b[^>]*>.*?</script>', '', (ROOT/'index.html').read_text(), flags=re.S)
source=re.sub(r'import\s*\{.*?\}\s*from\s*"[^"]+";','', (ROOT/'app.js').read_text(),flags=re.S)
source=source[:source.rindex('init().catch(')]
mock='''
const writes = [], payloads = [], docs = new Map();
const doc = (_db, ...path) => path.join('/');
const serverTimestamp = () => ({seconds: 1795600000});
const snapshot = (path) => ({id:path.split('/').at(-1), exists:()=>docs.has(path), data:()=>docs.get(path)});
const getDoc = async (path) => snapshot(path);
const collection = (_db,...path) => path.join('/');
const where = (...args) => args;
const query = (path,...clauses) => ({path,clauses});
const getDocs = async (q) => ({docs:[...docs.keys()].filter(p=>p.startsWith(q.path+'/')).map(snapshot)});
const writeBatch = () => {const staged=[];return {set:(p,d)=>staged.push(['set',p,d]),update:(p,d)=>staged.push(['update',p,d]),commit:async()=>{for(const [kind,path,data] of staged){writes.push([kind,path,data]);docs.set(path,kind==='update'?{...docs.get(path),...data}:data)}}}};
const runTransaction = async (_db, op) => {
  const staged=[];
  const result=await op({get:async(path)=>snapshot(path), update:(path,data)=>staged.push(['update',path,data]),set:(path,data)=>staged.push(['set',path,data])});
  for(const [kind,path,data] of staged){ writes.push([kind,path,data]); docs.set(path,kind==='update'?{...docs.get(path),...data}:data); }
  return result;
};
'''
fixture='''
window.GITLAB_CONNECTOR_INTEGRATION={enabled:true,label:'estimate::done',jobsCollection:'gitlab_jobs'};
window.TeamCalculatorIntegration={syncPayload:async p=>{payloads.push(p);return {ok:true}}};
const base='teams/T/sessions/S/issues/I';
const originalRole=currentRole;
let testRole='lead'; currentRole=()=>testRole;
currentUser={uid:'u',email:'lead@example.com',displayName:'Lead'};
state.teamId='T';state.sessionId='S';state.teams=[{id:'T',name:'Backend',developmentArea:'backend'}];
state.sessions=[{id:'S',name:'Sprint',developmentArea:'backend'}];
state.members=[]; db={};
const pending={id:'I',title:'Test issue',status:'pending',currentRound:1,estimateVersion:0,estimatedRole:'backend',estimatedTeamId:'T',estimatedTeamName:'Backend',gitlabUrl:'https://git.example.com/group/project/-/issues/1'};
function resetIssue(){ state.issue={...pending};state.issueId='I';state.issues=[state.issue];state.rounds=[];state.votes=[];state.historicalVotes=[];writes.length=0;payloads.length=0;docs.clear();docs.set(base,{...pending});docs.set('teams/T/sessions/S',{developmentArea:'backend'});testRole='lead';renderLeadIssueActions(); }
show(document.getElementById('appView')); show(document.getElementById('issueCard')); bindEvents(); resetIssue();
window.test={parseManualEstimate,chooseSessionId,compareSessionsNewestFirst,initialTaskLink,resetIssue,renderLeadIssueActions,renderRoundHistory,renderResults,issueDisplayStatusText,latestIssueEstimateInfo,manualRoundPayload,buildTeamCalendarEstimatePayload,buildGitLabEstimateJob,canSetManualEstimate,
  setRole:r=>{testRole=r;renderLeadIssueActions()},setStatus:s=>{state.issue.status=s;renderLeadIssueActions()},
  setServerStatus:s=>docs.get(base).status=s,
  normalFinalize:async()=>{resetIssue();state.issue.status='revealed';docs.get(base).status='revealed';docs.set(base+'/votes/v1',{userId:'v1',voterEmail:'member@example.com',value:3,updatedAt:{seconds:1795590000}});document.getElementById('finalEstimate').value='3';await finalizeEstimate()},
  updateFromDb:()=>{state.issue={...docs.get(base)};state.rounds=[docs.get(base+'/rounds/1')];renderLeadIssueActions();renderRoundHistory();renderResults()},
  read:()=>({writes,payloads,issue:docs.get(base),round:docs.get(base+'/rounds/1')}),
  state:()=>state,
};
'''
with sync_playwright() as pw:
    browser=pw.chromium.launch(executable_path=os.environ.get('CHROMIUM','/usr/bin/chromium'),args=['--no-sandbox'])
    page=browser.new_page(viewport={'width':1280,'height':900})
    page.set_content(html.replace('</head>', '<style>'+ (ROOT/'styles.css').read_text()+'</style></head>'))
    page.add_script_tag(content=mock+source+fixture)
    assert page.evaluate('test.parseManualEstimate("0,1")')==0.1
    assert page.evaluate('test.parseManualEstimate("0.25")')==0.25
    assert page.evaluate('test.parseManualEstimate("12,75")')==12.75
    for raw in ['', '0', '-1','0.099','1,2,3','NaN','Infinity','1e3','1 2']:
        assert page.evaluate('(v)=>test.parseManualEstimate(v)',raw) is None,raw
    assert page.evaluate('''()=>{const ss=[{id:'new',status:'finished',createdAt:{seconds:20}},{id:'old',status:'active',createdAt:{seconds:10}}];return [test.chooseSessionId(ss,'old',null,false),test.chooseSessionId(ss,'old',null,true),test.chooseSessionId(ss,'new','old',false),test.chooseSessionId([],null,null,false)]}''')==['new','old','old',None]
    assert page.evaluate('''()=>[{id:'old',createdAt:{seconds:10}},{id:'new',createdAt:{seconds:20}}].sort(test.compareSessionsNewestFirst)[0].id''')=='new'
    for role in ['member','initiator']:
        page.evaluate('(r)=>test.setRole(r)',role)
        assert page.get_by_role('button',name='Оценить без голосования').count()==0
    page.evaluate('test.setRole("admin")'); assert page.get_by_role('button',name='Оценить без голосования').count()==1
    page.evaluate('test.setRole("lead");test.setStatus("voting")'); assert page.get_by_role('button',name='Оценить без голосования').count()==0
    page.evaluate('test.resetIssue()')
    page.get_by_role('button',name='Оценить без голосования').click()
    page.locator('#manualEstimateValue').fill('0,09');page.locator('#saveManualEstimateBtn').click()
    assert '0,1' in page.locator('#manualEstimateMessage').inner_text()
    assert page.evaluate('test.read().writes.length')==0
    page.locator('#manualEstimateValue').fill('0,25');page.locator('#saveManualEstimateBtn').click()
    page.wait_for_function('test.read().payloads.length===1')
    result=page.evaluate('test.read()')
    assert result['issue']['finalEstimate']==0.25 and result['issue']['estimateMethod']=='manual' and result['issue']['status']=='estimated'
    assert result['issue']['estimateVersion']==1 and result['issue']['finalizedByUid']=='u'
    assert result['round']['votes']==[] and result['round']['revealedAt'] is None and result['round']['estimateMethod']=='manual'
    assert len(result['writes'])==3 and all('/votes/' not in w[1] and '/vote_status/' not in w[1] for w in result['writes'])
    assert result['writes'][2][2]['finalEstimate']==0.25 and result['payloads'][0]['finalEstimate']==0.25
    assert result['payloads'][0]['eventType']=='estimate_finalized' and result['payloads'][0]['integrationSchemaVersion']==3
    page.evaluate('test.updateFromDb()')
    assert 'Без голосования' in page.evaluate('test.issueDisplayStatusText(test.state().issue)')
    assert 'Оценка без голосования' in page.locator('#roundHistoryList').inner_text()
    assert 'Lead' in page.locator('#roundHistoryList').inner_text()
    assert not page.locator('#resultsCard').is_visible()
    assert page.evaluate('test.latestIssueEstimateInfo(test.state().issue).estimateMethod')=='manual'
    assert page.evaluate('test.manualRoundPayload(test.state().issue,1).estimateMethod')=='manual'
    page.evaluate('test.resetIssue()');page.get_by_role('button',name='Оценить без голосования').click()
    page.locator('#manualEstimateValue').fill('1,7');page.evaluate('test.setServerStatus("voting")');page.locator('#saveManualEstimateBtn').click()
    page.wait_for_function('document.getElementById("manualEstimateMessage").innerText.includes("голосование началось")')
    assert page.evaluate('test.read().writes.length')==0
    page.locator('#manualEstimateCancelBtn').click()
    assert page.evaluate('document.getElementById("manualEstimateDialog").open') is False
    page.evaluate('test.normalFinalize()')
    normal=page.evaluate('test.read()')
    assert normal['issue']['estimateMethod']=='voting' and normal['issue']['finalEstimate']==3
    assert normal['round']['votes'][0]['value']==3 and normal['round']['voteCount']==1
    assert normal['payloads'][0]['finalEstimate']==3 and normal['writes'][2][2]['finalEstimate']==3
    browser.close()
print('PASS: decimal validation, session selection, roles, no fake votes, history, integration contracts, concurrent stale state, cancellation, ordinary voting (Chromium; mocked Firestore).')
