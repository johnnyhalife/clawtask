import { beforeEach, afterEach, test, mock } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import bcrypt from 'bcryptjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { POST } from '../src/app/api/v1/agents/[id]/rotate-key/route';
import { GET as detail } from '../src/app/api/v1/agents/[id]/route';
import { GET as list } from '../src/app/api/v1/agents/route';
import { resolveActor } from '../src/lib/auth';
import { assignmentTransaction, admitFollowup } from '../src/lib/run-store';
import { POST as postComment } from '../src/app/api/v1/tasks/[id]/comments/route';
import { POST as postStatus } from '../src/app/api/v1/tasks/[id]/status/route';
import { addSseWriter } from '../src/lib/sse';
import { RunControl } from '../src/lib/run-control';
import { AdapterService } from '../src/lib/adapter';
import { POST as reconcile } from '../src/app/api/v1/tasks/[id]/reconcile-dispatch/route';
import { POST as resume } from '../src/app/api/v1/tasks/[id]/resume-approved/route';

let db: Database.Database, root: string;
const oldKey = 'synthetic-old-agent-key';
const humanKey = 'synthetic-human-token';
const originalHash = bcrypt.hash.bind(bcrypt);
const oldHash = bcrypt.hashSync(oldKey, 4);
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'clawtask-rotate-key-'));
  db = new Database(path.join(root, 'test.db'));
  db.pragma('foreign_keys=ON');
  db.exec(fs.readFileSync('src/db/schema.sql', 'utf8'));
  db.prepare('INSERT INTO humans(id,name,displayName) VALUES(?,?,?)').run('h','human','Human');
  db.prepare('INSERT INTO agents(id,openclawAgentId,displayName,apiKeyHash,apiKey) VALUES(?,?,?,?,?)').run('a','test','Test',oldHash,oldKey);
  db.prepare("INSERT INTO tasks(id,issueId,title,status) VALUES('t','TEST-001','Synthetic task','todo')").run();
  globalThis.__clawtask_db = db;
  process.env.CLAWTASK_UI_TOKEN = humanKey;
});
afterEach(() => {
  mock.restoreAll(); globalThis.__clawtask_db = undefined; globalThis.__clawtask_adapter = undefined;
  delete process.env.CLAWTASK_UI_TOKEN;
  db.close(); fs.rmSync(root, { recursive: true, force: true });
});
function req(token: string | null = humanKey) {
  return new NextRequest('http://localhost/api', { method:'POST', headers: token ? {Authorization:'Bearer '+token} : {} });
}
const props = (id='a') => ({params:Promise.resolve({id})});
const stored = () => db.prepare('SELECT * FROM agents WHERE id=?').get('a') as any;
const snapshot = () => JSON.stringify(['agents','tasks','task_dispatches','task_sessions','activity','comments'].map(t=>db.prepare('SELECT * FROM '+t).all()));
function dispatch(state: string) {
  db.prepare("UPDATE tasks SET assigneeId='a',assigneeType='agent' WHERE id='t'").run();
  db.prepare('INSERT INTO task_dispatches(id,taskId,agentId,sessionKey,runId,state) VALUES(?,?,?,?,?,?)').run('d','t','a','agent:test:clawtask:t',state==='pending'?null:'d',state);
}
function pauseHash() {
  const calls: Array<{key:string; release:()=>Promise<void>}> = [];
  mock.method(bcrypt, 'hash', (key: string, rounds: number) => new Promise<string>(resolve => {
    calls.push({key, release: async()=>resolve(await originalHash(key,rounds))});
  }));
  return calls;
}
async function hashing(calls: unknown[], n=1) {
  // Flush promise continuations, not timing-dependent sleeps.
  for(let i=0; i<20 && calls.length<n; i++) await Promise.resolve();
  assert.equal(calls.length,n);
}
function assertNoSecret(body: unknown, ...keys: string[]) {
  const text = JSON.stringify(body);
  for(const key of keys) assert.ok(!text.includes(key));
  assert.ok(!text.includes('apiKeyHash'));
}

test('dispatch reconciliation requires a human and delegates only the exact dispatch and run',async()=>{
  const {POST: reconcile}=await import('../src/app/api/v1/tasks/[id]/reconcile-dispatch/route');
  const calls: unknown[]=[];
  globalThis.__clawtask_adapter={reconcileDispatch:async(input:unknown)=>{calls.push(input);return 'reconciled';}} as any;
  db.prepare('INSERT INTO external_systems(id,name,apiKeyHash) VALUES(?,?,?)').run('e','Synthetic',bcrypt.hashSync('synthetic-external',4));
  const evidence={runId:'saved',endedAt:'2026-01-01T00:00:00.000Z',event:'run saved ended with stopReason=stop'};
  const request=(token:string|null, body:unknown={dispatchId:'dispatch',evidence})=>new NextRequest('http://localhost/api',{
    method:'POST',headers: token ? {Authorization:'Bearer '+token} : {},body:JSON.stringify(body),
  });
  for (const [token, code] of [[null,401],[oldKey,403],['synthetic-external',403]] as const) {
    assert.equal((await reconcile(request(token),props('TEST-001'))).status,code);
  }
  assert.equal((await reconcile(request(humanKey,{dispatchId:'dispatch'}),props('TEST-001'))).status,400);
  assert.equal((await reconcile(request(humanKey),props('missing'))).status,404);
  assert.equal(calls.length,0);
  assert.equal((await reconcile(request(humanKey),props('TEST-001'))).status,200);
  assert.deepEqual(calls,[{taskId:'t',actorId:'h',dispatchId:'dispatch',evidence}]);
});

test('approval recovery endpoint is human-only and never accepts a caller-supplied terminal receipt', async()=>{
  const {POST: resume}=await import('../src/app/api/v1/tasks/[id]/resume-approved/route');
  const calls: unknown[]=[];
  let result='run_unverified';
  globalThis.__clawtask_adapter={resumeApproved:async(input:unknown)=>{calls.push(input);return result;}} as any;
  db.prepare('INSERT INTO external_systems(id,name,apiKeyHash) VALUES(?,?,?)').run('e','Synthetic',bcrypt.hashSync('synthetic-external',4));
  const ids={dispatchId:'saved',runId:'saved',approvalCommentId:'approval',skipCommentIds:['old']};
  const request=(token:string|null,body:unknown=ids)=>new NextRequest('http://localhost/api',{
    method:'POST',headers:token ? {Authorization:'Bearer '+token} : {},body:JSON.stringify(body),
  });
  const task=props('TEST-001');
  for (const [token,code] of [[null,401],[oldKey,403],['synthetic-external',403]] as const) {
    assert.equal((await resume(request(token),task)).status,code);
  }
  for (const body of [{...ids,skipCommentIds:['old','old']},{...ids,skipCommentIds:['approval']},
      {...ids,evidence:{status:'ok'}},{...ids,skipCommentIds:undefined},
      {...ids,skipCommentIds:Array.from({length:101},(_,i)=>'old-'+i)}]) {
    assert.equal((await resume(request(humanKey,body),task)).status,400);
  }
  assert.equal((await resume(request(humanKey),props('missing'))).status,404);
  assert.equal(calls.length,0);
  const rejected=await resume(request(humanKey),task);
  assert.equal(rejected.status,409);
  assert.equal((await rejected.json()).error.code,'RUN_UNVERIFIED');
  assert.deepEqual(calls,[{taskId:'t',actorId:'h',...ids}]);
  result='reconciled';
  assert.equal((await resume(request(humanKey),task)).status,200);
  assert.equal((await resume(request(humanKey,{...ids,successorTaskId:'TEST-001'}),task)).status,400);
  assert.equal((await resume(request(humanKey,{...ids,successorTaskId:'missing'}),task)).status,404);
  db.prepare("INSERT INTO tasks(id,issueId,title,status) VALUES('successor','TEST-002','Continuation','todo')").run();
  const handoff=await resume(request(humanKey,{...ids,successorTaskId:'TEST-002'}),task);
  assert.equal(handoff.status,200);
  assert.equal((await handoff.json()).data.successorTaskId,'successor');
  assert.deepEqual(calls.at(-1),{taskId:'t',actorId:'h',...ids,successorTaskId:'successor'});
});

function recoveryFixture(mode: 'journal' | 'resume' | 'handoff') {
  const archived=mode!=='resume';
  dispatch('recovery');
  db.prepare("UPDATE task_dispatches SET errorCode='recovery_required',attempts=6,createdAt='2026-01-01T00:00:00.000Z'").run();
  db.prepare('UPDATE tasks SET status=? WHERE id=?').run(mode==='journal'?'done':'in_progress','t');
  const key='agent:test:clawtask:t';
  db.prepare('INSERT INTO task_sessions(taskId,agentId,sessionKey,sessionId) VALUES(?,?,?,?)').run('t','a',key,'s');
  const endedAt='2026-01-02T00:00:00.000Z';
  const evidence={runId:'d',endedAt,event:'run d ended with stopReason=stop'};
  const approval={dispatchId:'d',runId:'d',approvalCommentId:'approved-comment',skipCommentIds:['skipped'],
    ...(mode==='handoff'?{successorTaskId:'successor'}:{})};
  if(mode!=='journal') {
    for(const [id,content] of [['skipped','old input'],['approved-comment','approved']]) {
      db.prepare("INSERT INTO comments(id,taskId,authorId,authorType,content) VALUES(?,'t','h','human',?)").run(id,content);
      admitFollowup(db,db.prepare("SELECT * FROM tasks WHERE id='t'").get(),{id,content});
    }
    db.prepare("INSERT INTO tasks(id,issueId,title,status) VALUES('successor','TEST-002','Continuation','todo'),('other','TEST-003','Alternative','todo')").run();
  }
  // Run the real recovery methods without loading a developer device key or opening a socket.
  const adapter=Object.assign(Object.create(AdapterService.prototype),{connections:new Map()}) as AdapterService;
  globalThis.__clawtask_adapter=adapter;
  const conn={agentId:'a',openclawAgentId:'test',currentTaskId:'t',currentRunId:'d',handshakeDone:true,
    ws:{readyState:1},generation:1,gatewayVersion:'2026.12.5'};
  const connections=(adapter as any).connections as Map<string, unknown>;
  connections.set('a',conn);
  const rpc=mock.method(adapter as any,'sendReq',async(_conn:unknown,method:string)=>{
    if(method==='agent.wait') return {runId:'d',status:'ok',endedAt:Date.parse(endedAt)};
    assert.equal(method,'sessions.describe');
    return {session:{key,sessionId:'s',archived,activeRunIds:[],hasActiveRun:false,archiveReason:'manual',
      archivedAt:Date.parse(endedAt),lifecycleRevision:'archive-rev'}};
  });
  const wake=mock.method(adapter as any,'processNextTask',async()=>{});
  const body=mode==='journal'?{dispatchId:'d',evidence}:approval;
  const request=(payload:unknown=body)=>new NextRequest('http://localhost/api',{
    method:'POST',headers:{Authorization:'Bearer '+humanKey},body:JSON.stringify(payload),
  });
  const post=(payload:unknown=body)=>(mode==='journal'?reconcile:resume)(request(payload),props('TEST-001'));
  return {post,body,evidence,approval,adapter,conn,connections,rpc,wake};
}

for (const mode of ['journal','resume','handoff'] as const) {
  test(mode+' recovery emits one update per changed task after commit and supports exact offline replay',async()=>{
    const {post,evidence,approval,adapter,conn,connections,rpc,wake}=recoveryFixture(mode);
    const events: any[]=[];
    const unsubscribe=addSseWriter(event=>events.push({event,inTransaction:db.inTransaction,
      owner:db.prepare("SELECT state FROM task_dispatches WHERE id='d'").pluck().get(),
      audit:db.prepare("SELECT count(*) FROM activity WHERE taskId='t'").pluck().get()}));
    try {
      const beforeCommit=snapshot();
      connections.clear();
      assert.equal((await post()).status,503);
      if (mode==='journal') {
        assert.equal((await post({dispatchId:'missing',evidence:{...evidence,event:'not a terminal event'}})).status,400);
      }
      assert.equal(snapshot(),beforeCommit);
      assert.equal(events.length,0);
      assert.equal(rpc.mock.callCount(),0);
      connections.set('a',conn);
      const response=await post();
      assert.equal(response.status,200);
      assert.equal((await response.json()).data.result,'reconciled');
      const before=snapshot(), rpcCount=rpc.mock.callCount();
      connections.clear();
      const replay=await post();
      assert.equal(replay.status,200);
      assert.equal((await replay.json()).data.result,'already_reconciled');
      if(mode==='journal') {
        const wrong=await post({dispatchId:'d',evidence:{...evidence,endedAt:'2026-01-03T00:00:00.000Z'}});
        assert.equal(wrong.status,409);
        for(const changes of [{endedAt:'2025-12-31T00:00:00.000Z'},{event:'not a terminal event'}]) {
          assert.equal((await post({dispatchId:'d',evidence:{...evidence,...changes}})).status,400);
        }
        assert.equal(await adapter.reconcileDispatch({taskId:'t',actorId:'other',dispatchId:'d',evidence}),'conflict');
      } else {
        for(const changes of [{skipCommentIds:[]},{approvalCommentId:'other-comment'},{successorTaskId:'other'}]) {
          assert.equal((await post({...approval,...changes})).status,409);
        }
        assert.equal(await adapter.resumeApproved({taskId:'t',actorId:'other',...approval}),'conflict');
      }
      assert.equal(snapshot(),before);
      assert.equal(rpc.mock.callCount(),rpcCount);
      assert.equal(wake.mock.callCount(),1);
      assert.equal(conn.currentRunId,null);
      assert.deepEqual(events.map(({event,inTransaction,owner,audit})=>[event.type,event.data.id,inTransaction,owner,audit]),
        (mode==='handoff'?['t','successor']:['t']).map(id=>['task.updated',id,false,'completed',1]));
    } finally { unsubscribe(); }
  });
}

test('successor admission maps only AssignmentConflict to 409 and rolls back all changes',async()=>{
  const {post,conn,wake}=recoveryFixture('handoff');
  const events: unknown[]=[]; const unsubscribe=addSseWriter(event=>events.push(event));
  try {
    db.exec(      "CREATE TRIGGER conflicting_admission AFTER UPDATE OF assigneeId ON tasks WHEN NEW.id='successor' BEGIN "+
      "INSERT INTO task_dispatches(id,taskId,agentId,sessionKey,state) VALUES('conflict','successor','another-agent','another-session','pending'); END;");
    const before=snapshot();
    const response=await post();
    assert.equal(response.status,409);
    assert.equal((await response.json()).error.code,'ASSIGNMENT_CONFLICT');
    assert.equal(snapshot(),before);
    db.exec("DROP TRIGGER conflicting_admission; CREATE TRIGGER fail_audit BEFORE INSERT ON activity BEGIN SELECT RAISE(ABORT,'unexpected audit error'); END;");
    await assert.rejects(post(),/unexpected audit error/);
    assert.equal(snapshot(),before);
    assert.equal(conn.currentRunId,'d');
    assert.equal(wake.mock.callCount(),0);
    assert.deepEqual(events,[]);
  } finally { unsubscribe(); }
});

test('human idle rotation revokes old key, authenticates replacement, hides detail/list and emits no activity/logs/events', async()=>{
  const log=mock.method(console,'info',()=>{});
  const events: unknown[]=[]; const unsubscribe=addSseWriter(event=>events.push(event));
  const res=await POST(req(),props()); assert.equal(res.status,200);
  const body=await res.json(); assert.match(body.data.apiKey,/^[a-f0-9]{64}$/);
  assert.equal(stored().apiKey,body.data.apiKey);
  assert.ok(await bcrypt.compare(body.data.apiKey,stored().apiKeyHash));
  assert.equal(await resolveActor(req(oldKey)),null);
  assert.deepEqual(await resolveActor(req(body.data.apiKey)),{actorId:'a',actorType:'agent'});
  assertNoSecret(await (await detail(req(),props())).json(),oldKey,body.data.apiKey,stored().apiKeyHash);
  assertNoSecret(await (await list()).json(),oldKey,body.data.apiKey,stored().apiKeyHash);
  assert.equal((db.prepare('SELECT count(*) n FROM activity').get() as any).n,0);
  assert.equal(log.mock.callCount(),0); assert.deepEqual(events,[]); unsubscribe();
});
for(const [name,token,expected] of [['missing',null,401],['invalid','synthetic-invalid',401],['agent',oldKey,403],['external','synthetic-external',403]] as const) {
  test(name+' actor cannot rotate or disclose credentials',async()=>{
    db.prepare('INSERT INTO external_systems(id,name,apiKeyHash) VALUES(?,?,?)').run('e','Synthetic',bcrypt.hashSync('synthetic-external',4));
    const before=snapshot(); const res=await POST(req(token),props());
    assert.equal(res.status,expected); assert.equal(snapshot(),before);
    assertNoSecret(await res.json(),oldKey,oldHash);
  });
}
test('authorized missing agent is 404',async()=>assert.equal((await POST(req(),props('missing'))).status,404));
for(const state of ['pending','submitting','running','recovery','outcome_required']) test(state+' durable work rejects without changing any state',async()=>{
  dispatch(state); const before=snapshot(); const res=await POST(req(),props());
  assert.equal(res.status,409); assert.equal((await res.json()).error.code,'AGENT_BUSY'); assert.equal(snapshot(),before);
});
test('completed historical work permits rotation',async()=>{
  dispatch('completed'); assert.equal((await POST(req(),props())).status,200);
});
for(const kind of ['assignment','followup','automatic']) test(kind+' admission while hashing wins; rotation rechecks atomically',async()=>{
  const calls=pauseHash(); const rotation=POST(req(),props()); await hashing(calls);
  if(kind==='assignment') assignmentTransaction(db,'t',true,()=>db.prepare("UPDATE tasks SET assigneeId='a',assigneeType='agent' WHERE id='t'").run());
  else if(kind==='followup') {
    db.prepare("UPDATE tasks SET assigneeId='a',assigneeType='agent' WHERE id='t'").run();
    db.prepare("INSERT INTO comments(id,taskId,authorId,authorType,content) VALUES('c','t','h','human','Synthetic followup')").run();
    db.transaction(()=>admitFollowup(db,db.prepare("SELECT * FROM tasks WHERE id='t'").get(),{id:'c',content:'Synthetic followup'}))();
  } else {
    db.prepare("UPDATE tasks SET assigneeId='a',assigneeType='agent' WHERE id='t'").run();
    const control=new RunControl(db,async()=>({session:{sessionId:'s',hasActiveRun:true,archived:false}}),()=>true,()=>oldKey);
    await control.pump({agentId:'a',openclawAgentId:'test',currentTaskId:null,currentRunId:null});
  }
  const before=snapshot(); await calls[0].release(); const res=await rotation;
  assert.equal(res.status,409); assert.equal(snapshot(),before);
});
test('overlapping rotations return one success and one explicit stale conflict',async()=>{
  const calls=pauseHash(); const first=POST(req(),props()), second=POST(req(),props()); await hashing(calls,2);
  await calls[0].release(); const a=await first; assert.equal(a.status,200); const key=(await a.json()).data.apiKey;
  await calls[1].release(); const b=await second; assert.equal(b.status,409); assert.equal((await b.json()).error.code,'KEY_CONFLICT');
  assert.equal(stored().apiKey,key); assert.ok(await resolveActor(req(key)));
});
test('delete during hashing is 404 without replacement disclosure',async()=>{
  const calls=pauseHash(); const rotation=POST(req(),props()); await hashing(calls);
  db.prepare("DELETE FROM agents WHERE id='a'").run(); await calls[0].release();
  const res=await rotation; assert.equal(res.status,404); assertNoSecret(await res.json(),calls[0].key);
});
test('zero affected rows never returns success or replacement',async()=>{
  db.exec("CREATE TRIGGER suppress_rotation BEFORE UPDATE OF apiKey ON agents BEGIN SELECT RAISE(IGNORE); END");
  const before=snapshot(); const res=await POST(req(),props()); assert.equal(res.status,409); assert.equal(snapshot(),before);
  assertNoSecret(await res.json(),oldKey,oldHash);
});
test('rotation first: later fake-gateway dispatch uses new key and completes once; rotation during delivered work rejects',async()=>{
  globalThis.__clawtask_adapter={notifyTaskState:async()=>{}} as any;
  const rotation=await POST(req(),props()); assert.equal(rotation.status,200); const key=(await rotation.json()).data.apiKey;
  assignmentTransaction(db,'t',true,()=>db.prepare("UPDATE tasks SET assigneeId='a',assigneeType='agent' WHERE id='t'").run());
  const calls: string[]=[];
  const control=new RunControl(db,async(_,method,p)=>{
    calls.push(method);
    if(method==='sessions.describe') return {session:{sessionId:'s',hasActiveRun:false,archived:false}};
    if(method==='agent') {assert.equal(p.message,key); assert.equal((await POST(req(),props())).status,409); assert.ok(await resolveActor(req(key))); return {runId:p.idempotencyKey};}
    if(method==='agent.wait') {
      const taskProps={params:Promise.resolve({id:'t'})};
      const request=(body: unknown)=>new NextRequest('http://localhost/api',{method:'POST',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify(body)});
      assert.equal((await postComment(request({content:'Synthetic completion'}),taskProps)).status,201);
      assert.equal((await postStatus(request({status:'done'}),taskProps)).status,200);
      return {runId:p.runId,status:'ok',endedAt:123};
    }
    if(method==='sessions.patch') return {ok:true,entry:{sessionId:'s',archivedAt:123}};
    throw Error(method);
  },()=>true,()=>stored().apiKey,()=>{},async(_conn,_row,session)=>session);
  const conn={agentId:'a',openclawAgentId:'test',currentTaskId:null,currentRunId:null};
  await control.pump(conn); await control.pump(conn);
  assert.equal(calls.filter(m=>m==='agent').length,1);
  assert.equal((db.prepare('SELECT state FROM task_dispatches').get() as any).state,'completed');
});

test('pending to submitting while hashing blocks rotation and retains delivered credential',async()=>{
  dispatch('pending');
  const calls=pauseHash(); const rotation=POST(req(),props()); await hashing(calls);
  let delivered!:()=>void, releaseGateway!:()=>void;
  const delivery=new Promise<void>(resolve=>{delivered=resolve;});
  const waiting=new Promise<void>(resolve=>{releaseGateway=resolve;});
  const control=new RunControl(db,async(_,method,p)=>{
    if(method==='sessions.describe') return {session:{sessionId:'s',hasActiveRun:false,archived:false}};
    if(method==='agent') {assert.equal(p.message,oldKey); delivered(); await waiting; return {runId:p.idempotencyKey};}
    if(method==='agent.wait') return {runId:p.runId,status:'timeout'};
    throw Error(method);
  },()=>true,()=>stored().apiKey,()=>{},async(_conn,_row,session)=>session);
  const pump=control.pump({agentId:'a',openclawAgentId:'test',currentTaskId:null,currentRunId:null});
  await delivery; assert.equal((db.prepare('SELECT state FROM task_dispatches').get() as any).state,'submitting');
  const before=snapshot(); await calls[0].release(); assert.equal((await rotation).status,409); assert.equal(snapshot(),before);
  assert.ok(await resolveActor(req(oldKey))); releaseGateway(); await pump;
});
