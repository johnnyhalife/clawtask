import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunControl } from '../src/lib/run-control';
import { admitAssignment, admitFollowup } from '../src/lib/run-store';
import { recordApprovalDecision, recordApprovalProposal } from '../src/lib/approval-requests';
let db: Database.Database,root: string;
beforeEach(()=>{root=fs.mkdtempSync(path.join(os.tmpdir(),'clawtask-run-'));db=new Database(path.join(root,'test.db'));db.pragma('foreign_keys=ON');db.exec(fs.readFileSync('src/db/schema.sql','utf8'));db.prepare('INSERT INTO agents(id,openclawAgentId,displayName,apiKeyHash) VALUES(?,?,?,?)').run('a','test','Test','unused');task('t');});
afterEach(()=>{db.close();fs.rmSync(root,{recursive:true,force:true});});
function task(id:string,status='in_progress'){db.prepare('INSERT INTO tasks(id,issueId,title,status,assigneeId,assigneeType) VALUES(?,?,?,?,?,?)').run(id,id.toUpperCase(),id,status,'a','agent');}
function status(id:string,value:string){db.prepare('UPDATE tasks SET status=? WHERE id=?').run(value,id);}
function follow(id:string,taskId='t'){db.transaction(()=>{db.prepare("INSERT INTO comments(id,taskId,authorId,authorType,content) VALUES(?,?,?,'human',?)").run(id,taskId,'h',id);admitFollowup(db,db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId),{id,content:id});})();}
function row(){return db.prepare('SELECT * FROM task_dispatches ORDER BY seq LIMIT 1').get() as any;}
function deferred(){let resolve!: (value:any)=>void;const promise=new Promise<any>(r=>{resolve=r;});return {promise,resolve};}
function fake(){
 const conn:any={agentId:'a',openclawAgentId:'test',currentTaskId:null,currentRunId:null,generation:1};let available=true;
 const calls:any[]=[];const sessions=new Map<string,any>();
 const get=(key:string)=>{if(!sessions.has(key))sessions.set(key,{key,sessionId:'session-'+key,hasActiveRun:false,archived:false});return sessions.get(key);};
 let handler: ((method:string,params:any)=>Promise<any>|any)|undefined;
 const request=async(_:any,method:string,params:any)=>{calls.push({method,params});if(handler){const value=await handler(method,params);if(value!==undefined)return value;}
  const session=get(params.key??'agent:test:clawtask:t');
  if(method==='sessions.describe')return {session:{...session}};
  if(method==='sessions.patch'){assert.equal(params.expectedSessionId,session.sessionId);session.archived=params.archived;return {ok:true,key:params.key,entry:{sessionId:session.sessionId,...params.archived?{archivedAt:123}:{}}};}
  if(method==='agent')return {runId:params.idempotencyKey,status:'accepted'};
  if(method==='agent.wait')return {runId:params.runId,status:'timeout'};
  throw Error('Unknown RPC '+method);
 };
 const create=(runtime: ConstructorParameters<typeof RunControl>[5] = async(_conn,_row,session)=>session)=>new RunControl(db,request,()=>available,(task,comment)=>comment?.id??task.id,()=>{},runtime);
 return {conn,calls,get,create,setHandler:(fn:typeof handler)=>{handler=fn;},disconnect:()=>{available=false;},reconnect:()=>{available=true;},control:create()};
}
const sends=(f:ReturnType<typeof fake>)=>f.calls.filter(c=>c.method==='agent');
const patches=(f:ReturnType<typeof fake>)=>f.calls.filter(c=>c.method==='sessions.patch');

async function staleOwner() {
 const f=fake();
 await f.control.pump(f.conn);await f.control.pump(f.conn);await f.control.pump(f.conn);
 status('t','done');
 Object.assign(f.get('agent:test:clawtask:t'),{archived:true,activeRunIds:[]});
 task('next','done');follow('next-comment','next');
 const saved=row();
 const proof={runId:saved.runId,endedAt:new Date().toISOString(),event:'run '+saved.runId+' ended with stopReason=stop'};
 return {f,saved,proof};
}

test('operator recovery preserves the run, audits the reconciliation, and resumes the ordinary queue once',async()=>{
 const {f,saved,proof}=await staleOwner();
 const input={taskId:'t',actorId:'operator',dispatchId:saved.id,evidence:proof};
 assert.equal(await f.control.reconcileExhaustedRun(()=>f.conn,input),'reconciled');
 assert.equal(f.conn.currentRunId,null);
 assert.equal(row().runId,saved.runId);assert.equal(row().attempts,6);
 assert.equal(row().state,'completed');assert.equal(row().errorCode,'operator_reconciled');
 const audit=db.prepare("SELECT * FROM activity WHERE verb='dispatch_reconciled'").all() as any[];
 assert.equal(audit.length,1);assert.equal(audit[0].actorId,'operator');
 assert.equal(JSON.parse(audit[0].meta).evidence.runId,saved.runId);
 await f.control.pump(f.conn);
 assert.deepEqual(sends(f).map(c=>c.params.message),['t','next-comment']);
 const nextRun=f.conn.currentRunId;
 assert.equal(await f.control.reconcileExhaustedRun(()=>f.conn,input),'already_reconciled');
 assert.equal(f.conn.currentRunId,nextRun);
 assert.equal(patches(f).length,0);
});

test('operator recovery refuses missing or mismatched proof, active and replaced sessions, and changed ownership',async()=>{
 const {f,saved,proof}=await staleOwner();
 const input={taskId:'t',actorId:'operator',dispatchId:saved.id,evidence:proof};
 assert.equal(await f.control.reconcileExhaustedRun(()=>f.conn,{...input,evidence:{...proof,event:'idle'}}),'invalid_evidence');
 assert.equal(await f.control.reconcileExhaustedRun(()=>f.conn,{...input,evidence:{...proof,runId:'different',event:'run different ended with stopReason=stop'}}),'conflict');
 const session=f.get('agent:test:clawtask:t');
 session.hasActiveRun=true;
 assert.equal(await f.control.reconcileExhaustedRun(()=>f.conn,input),'session_unverified');
 session.hasActiveRun=false;session.sessionId='replacement';
 assert.equal(await f.control.reconcileExhaustedRun(()=>f.conn,input),'session_unverified');
 session.sessionId='session-agent:test:clawtask:t';
 f.setHandler(m=>{if(m==='sessions.describe') f.conn.currentRunId='different';});
 assert.equal(await f.control.reconcileExhaustedRun(()=>f.conn,input),'conflict');
 assert.deepEqual(row(),saved);assert.equal(f.conn.currentRunId,'different');assert.equal(sends(f).length,1);
 assert.equal(db.prepare("SELECT count(*) n FROM activity WHERE verb='dispatch_reconciled'").pluck().get(),0);
});

test('operator recovery rejects changed durable state and rolls back if the audit cannot be saved',async()=>{
 const {f,saved,proof}=await staleOwner();
 const input={taskId:'t',actorId:'operator',dispatchId:saved.id,evidence:proof};
 f.setHandler(m=>{if(m==='sessions.describe') status('t','in_progress');});
 assert.equal(await f.control.reconcileExhaustedRun(()=>f.conn,input),'conflict');
 assert.deepEqual(row(),saved);
 status('t','done');f.setHandler(undefined);
 db.exec("CREATE TRIGGER reject_recovery BEFORE INSERT ON activity BEGIN SELECT RAISE(ABORT,'audit rejected'); END;");
 await assert.rejects(f.control.reconcileExhaustedRun(()=>f.conn,input),/audit rejected/);
 assert.deepEqual(row(),saved);assert.equal(f.conn.currentRunId,saved.runId);assert.equal(sends(f).length,1);
});

test('journal reconciliation rejects missing active-run evidence and a changed connection generation',async()=>{
 const {f,saved,proof}=await staleOwner();
 const input={taskId:'t',actorId:'operator',dispatchId:saved.id,evidence:proof};
 const session=f.get(saved.sessionKey);
 const tables=['tasks','task_dispatches','task_sessions','activity'];
 const snapshot=()=>tables.map(table=>db.prepare('SELECT * FROM '+table).all());
 const before=snapshot();
 for (const activeRunIds of [undefined,null,{},['child']]) {
  f.setHandler(m=>m==='sessions.describe'?{session:{...session,activeRunIds}}:undefined);
  assert.equal(await f.control.reconcileExhaustedRun(()=>f.conn,input),'session_unverified');
  assert.deepEqual(snapshot(),before);
 }
 f.setHandler(m=>{if(m==='sessions.describe') f.conn.generation++;});
 assert.equal(await f.control.reconcileExhaustedRun(()=>f.conn,input),'conflict');
 assert.deepEqual(snapshot(),before);
 assert.equal(f.conn.currentRunId,saved.runId);
});

async function detachedWithLostRun() {
 const {f,saved}=await staleOwner();
 const session=f.get(saved.sessionKey);
 f.conn.gatewayVersion='2026.12.5';
 Object.assign(session,{archived:true,archiveReason:'manual',archivedAt:Date.now(),lifecycleRevision:'archive-r1'});
 follow('old-followup');
 db.prepare("UPDATE tasks SET status='todo',assigneeId=NULL,assigneeType=NULL WHERE id='t'").run();
 db.prepare("INSERT INTO task_dispatches(id,taskId,agentId,sessionKey,runId,state,errorCode) VALUES('historical','t','a',?,'older-run','outcome_required','terminal_without_task_outcome')").run(saved.sessionKey);
 const pendingId=db.prepare("SELECT id FROM task_dispatches WHERE commentId='old-followup'").pluck().get() as string;
 const input={taskId:'t',dispatchId:saved.id,runId:saved.runId,actorId:'operator',
  expectedLifecycleRevision:'archive-r1',cancelPendingDispatchIds:[pendingId]};
 return {f,saved,session,input,pendingId};
}

test('retiring the exact archived run unblocks the next task without replaying detached work',async()=>{
 const {f,saved,input,pendingId}=await detachedWithLostRun();
 assert.equal(await f.control.retireDispatch(()=>f.conn,input),'reconciled');
 assert.equal(f.conn.currentRunId,null);
 assert.deepEqual(row(),{...saved,state:'completed',errorCode:'operator_retired_without_retry'});
 assert.equal(db.prepare('SELECT errorCode FROM task_dispatches WHERE id=?').pluck().get(pendingId),'operator_cancelled_by_retirement');
 assert.equal(db.prepare("SELECT state FROM task_dispatches WHERE id='historical'").pluck().get(),'outcome_required');
 assert.equal(db.prepare("SELECT content FROM comments WHERE id='old-followup'").pluck().get(),'old-followup');
 assert.deepEqual(db.prepare("SELECT status,assigneeId,assigneeType FROM tasks WHERE id='t'").get(),
  {status:'todo',assigneeId:null,assigneeType:null});
 assert.throws(()=>admitAssignment(db,{id:'t',status:'todo',assigneeId:'a',assigneeType:'agent'}),/retired/i);
 await f.control.pump(f.conn);
 assert.deepEqual(sends(f).map(call=>call.params.message),['t','next-comment']);
 const nextRun=f.conn.currentRunId;
 assert.equal(await f.control.retireDispatch(()=>f.conn,input),'already_reconciled');
 assert.equal(await f.control.retireDispatch(()=>f.conn,{...input,actorId:'other'}),'conflict');
 assert.equal(f.conn.currentRunId,nextRun);
 assert.equal(db.prepare("SELECT COUNT(*) FROM activity WHERE verb='dispatch_retired'").pluck().get(),1);
});

test('retirement holds ownership on absent or changed archive fence, pending scope or connection',async()=>{
 const {f,saved,session,input}=await detachedWithLostRun();
 assert.equal(await f.control.retireDispatch(()=>f.conn,{...input,cancelPendingDispatchIds:[]}),'conflict');
 const good={...session};
 for (const bad of [{archived:false},{archiveReason:'automatic'},{activeRunIds:['other']},
  {activeRunIds:undefined},{sessionId:'replacement'},{lifecycleRevision:'other'}]) {
  Object.assign(session,good,bad);
  assert.equal(await f.control.retireDispatch(()=>f.conn,input),'session_unverified');
 }
 Object.assign(session,good);
 f.setHandler(m=>{if(m==='sessions.describe') f.conn.generation++;});
 assert.equal(await f.control.retireDispatch(()=>f.conn,input),'conflict');
 assert.deepEqual(row(),saved);
 assert.equal(sends(f).length,1);
 assert.equal(db.prepare("SELECT COUNT(*) FROM activity WHERE verb='dispatch_retired'").pluck().get(),0);
});

test('retirement rolls back owner, unsent dispatch and session together when the audit fails',async()=>{
 const {f,saved,input}=await detachedWithLostRun();
 const snapshot=()=>['tasks','task_dispatches','task_sessions','activity','comments'].map(table=>db.prepare('SELECT * FROM '+table).all());
 const before=snapshot();
 db.exec("CREATE TRIGGER reject_retirement BEFORE INSERT ON activity WHEN NEW.verb='dispatch_retired' BEGIN SELECT RAISE(ABORT,'retirement audit rejected'); END;");
 await assert.rejects(f.control.retireDispatch(()=>f.conn,input),/retirement audit rejected/);
 assert.deepEqual(snapshot(),before);
 assert.equal(f.conn.currentRunId,saved.runId);
 assert.equal(sends(f).length,1);
});

test('retirement refuses a new follow-up admitted while reading the archive fence',async()=>{
 const {f,saved,input,session}=await detachedWithLostRun();
 const started=deferred(), reply=deferred();
 f.setHandler(async method=>{if(method==='sessions.describe'){started.resolve(undefined);return reply.promise;}});
 const retiring=f.control.retireDispatch(()=>f.conn,input);
 await started.promise;
 db.prepare("INSERT INTO comments(id,taskId,authorId,authorType,content) VALUES('late-followup','t','h','human','Later instruction')").run();
 db.prepare("INSERT INTO task_dispatches(id,taskId,agentId,sessionKey,commentId,state) VALUES('late-dispatch','t','a',?,'late-followup','pending')").run(saved.sessionKey);
 reply.resolve({session});
 assert.equal(await retiring,'conflict');
 assert.deepEqual(row(),saved);
 assert.equal(db.prepare("SELECT state FROM task_dispatches WHERE id='late-dispatch'").pluck().get(),'pending');
 assert.equal(db.prepare("SELECT COUNT(*) FROM activity WHERE verb='dispatch_retired'").pluck().get(),0);
});

test('retirement blocks reassignment even without an older outcome-required row',async()=>{
 const {f,input}=await detachedWithLostRun();
 db.prepare("DELETE FROM task_dispatches WHERE id='historical'").run();
 assert.equal(await f.control.retireDispatch(()=>f.conn,input),'reconciled');
 assert.throws(()=>admitAssignment(db,{id:'t',status:'todo',assigneeId:'a',assigneeType:'agent'}),/retired/i);
});

async function heldApproval() {
 const {f,saved}=await staleOwner();
 status('t','in_progress');
 status('next','blocked');
 const session=f.get(saved.sessionKey);
 Object.assign(session,{archived:false,status:'done',activeRunIds:[],lastRunId:'unrelated'});
 follow('earlier');follow('approved-comment');
 db.prepare("UPDATE comments SET content='approved' WHERE id='approved-comment'").run();
 const input={taskId:'t',actorId:'h',dispatchId:saved.id,runId:saved.runId,
  approvalCommentId:'approved-comment',skipCommentIds:['earlier']};
 const terminal={runId:saved.runId,status:'ok',endedAt:Date.now()};
 f.setHandler((m,p)=>m==='agent.wait' && p.runId===saved.runId ? terminal : undefined);
 return {f,saved,session,input,terminal};
}

test('approval recovery retires only the old owner, preserves history, and submits the selected comment once',async()=>{
 const {f,saved,input}=await heldApproval();
 const approval=db.prepare("SELECT id FROM task_dispatches WHERE commentId='approved-comment'").pluck().get();
 const replays=await Promise.all([f.control.resumeApproved(()=>f.conn,input),f.control.resumeApproved(()=>f.conn,input)]);
 assert.deepEqual(replays,['reconciled','already_reconciled']);
 assert.equal(f.conn.currentRunId,null);
 assert.deepEqual(row(),{...saved,state:'completed',errorCode:'operator_retired_for_approval'});
 assert.equal(db.prepare("SELECT status FROM tasks WHERE id='t'").pluck().get(),'in_progress');
 assert.equal(db.prepare("SELECT errorCode FROM task_dispatches WHERE commentId='earlier'").pluck().get(),'operator_skipped_for_approval');
 assert.equal(db.prepare("SELECT content FROM comments WHERE id='earlier'").pluck().get(),'earlier');
 const audit=db.prepare("SELECT meta FROM activity WHERE verb='dispatch_approval_resumed'").pluck().all() as string[];
 assert.equal(audit.length,1);
 assert.equal(JSON.parse(audit[0]).approvalDispatchId,approval);
 assert.equal(JSON.parse(audit[0]).runId,saved.runId);
 assert.equal(await f.control.resumeApproved(()=>f.conn,{...input,skipCommentIds:[]}),'conflict');
 await f.create().pump(f.conn);await f.control.pump(f.conn);
 assert.deepEqual(sends(f).map(c=>[c.params.message,c.params.idempotencyKey]),[['t',saved.id],['approved-comment',approval]]);
 assert.equal(sends(f)[1].params.expectedExistingSessionId,'session-'+saved.sessionKey);
 assert.equal(patches(f).length,0);
});

test('approval recovery refuses a timeout, another run, a yielded run, or a missing end timestamp despite idle session',async()=>{
 const {f,saved,input,terminal}=await heldApproval();
 for(const proof of [{...terminal,status:'timeout'}, {...terminal,runId:'unrelated'},
  {...terminal,yielded:true}, {...terminal,endedAt:NaN}, {...terminal,endedAt:0},undefined]) {
  f.setHandler(m=>m==='agent.wait'?proof:undefined);
  assert.equal(await f.control.resumeApproved(()=>f.conn,input),'run_unverified');
  assert.deepEqual(row(),saved);
 }
 assert.equal(f.conn.currentRunId,saved.runId);
 assert.equal(sends(f).length,1);
});

test('approval recovery requires the exact original, unarchived and explicitly idle session',async()=>{
 const {f,saved,input,session,terminal}=await heldApproval();
 for(const changed of [{status:'queued'}, {hasActiveRun:true}, {activeRunIds:['different']},
  {activeRunIds:undefined}, {sessionId:'replaced'}, {archived:true}]) {
  f.setHandler(m=>m==='agent.wait'?terminal:m==='sessions.describe'?{session:{...session,...changed}}:undefined);
  assert.equal(await f.control.resumeApproved(()=>f.conn,input),'session_unverified');
  assert.deepEqual(row(),saved);
 }
});

test('approval recovery refuses ambiguous, non-approval, or concurrently changed queued input',async()=>{
 const {f,saved,input,terminal}=await heldApproval();
 for(const wrong of [{skipCommentIds:[]},{actorId:'other'},{approvalCommentId:'earlier',skipCommentIds:['approved-comment']}]) {
  assert.equal(await f.control.resumeApproved(()=>f.conn,{...input,...wrong}),'conflict');
 }
 f.setHandler(m=>{
  if(m==='agent.wait') return terminal;
  if(m==='sessions.describe') follow('new-comment');
 });
 assert.equal(await f.control.resumeApproved(()=>f.conn,input),'conflict');
 assert.deepEqual(row(),saved);
 assert.equal(db.prepare("SELECT count(*) FROM task_dispatches WHERE taskId='t' AND state='pending'").pluck().get(),3);
});

test('approval recovery rolls back on audit failure and never sends an edited approval after release',async()=>{
 const {f,saved,input}=await heldApproval();
 db.exec("CREATE TRIGGER refuse_approval BEFORE INSERT ON activity BEGIN SELECT RAISE(ABORT,'audit rejected'); END;");
 await assert.rejects(f.control.resumeApproved(()=>f.conn,input),/audit rejected/);
 assert.deepEqual(row(),saved);
 assert.equal(db.prepare("SELECT state FROM task_dispatches WHERE commentId='earlier'").pluck().get(),'pending');
 db.exec('DROP TRIGGER refuse_approval;');
 assert.equal(await f.control.resumeApproved(()=>f.conn,input),'reconciled');
 db.prepare("UPDATE comments SET content='do not proceed' WHERE id='approved-comment'").run();
 await f.control.pump(f.conn);
 assert.equal(sends(f).length,1);
 assert.equal(db.prepare("SELECT state FROM task_dispatches WHERE commentId='approved-comment'").pluck().get(),'pending');
});

test('approval recovery does not reopen a task closed after queue release',async()=>{
 const {f,input}=await heldApproval();
 assert.equal(await f.control.resumeApproved(()=>f.conn,input),'reconciled');
 status('t','done');
 await f.control.pump(f.conn);
 assert.equal(db.prepare("SELECT status FROM tasks WHERE id='t'").pluck().get(),'done');
 assert.equal(sends(f).length,1);
});

test('startup migrates legacy held approvals without rewriting unrelated dispatch diagnostics',()=>{
 const data=path.join(root,'.clawtask'); fs.mkdirSync(data);
 const legacy=new Database(path.join(data,'clawtask.db'));
 try {
  legacy.exec(fs.readFileSync('src/db/schema.sql','utf8').replace(/^  operatorApproved .*\n/m,''));
  legacy.exec("INSERT INTO tasks(id,issueId,title) VALUES('legacy','LEGACY','Legacy task');");
  const add=legacy.prepare("INSERT INTO task_dispatches(id,taskId,agentId,sessionKey,state,errorCode) VALUES(?,'legacy','a','saved',?,?)");
  add.run('held','pending','operator_approved_followup');
  add.run('historical','completed','operator_skipped_for_approval');
  add.run('ordinary','pending','restore_or_identity_failed');
 } finally { legacy.close(); }
 const child=spawnSync(process.execPath,['--import','tsx','-e',
  "const db=require('./src/db/db.ts').getDb(); console.log(JSON.stringify(db.prepare('SELECT id,operatorApproved,errorCode FROM task_dispatches ORDER BY seq').all())); db.close();"],
  {env:{...process.env,HOME:root},encoding:'utf8'});
 assert.equal(child.status,0,child.stderr);
 assert.deepEqual(JSON.parse(child.stdout.trim()),[
  {id:'held',operatorApproved:1,errorCode:null},
  {id:'historical',operatorApproved:0,errorCode:'operator_skipped_for_approval'},
  {id:'ordinary',operatorApproved:0,errorCode:'restore_or_identity_failed'},
 ]);
});

test('a held approval keeps later same-task comments behind it without holding unrelated work',async()=>{
 const {f,input}=await heldApproval();
 assert.equal(await f.control.resumeApproved(()=>f.conn,input),'reconciled');
 follow('later-comment');
 status('t','done'); task('unrelated','done'); follow('unrelated-comment','unrelated');
 await f.control.pump(f.conn);
 assert.equal(db.prepare("SELECT status FROM tasks WHERE id='t'").pluck().get(),'done');
 assert.deepEqual(sends(f).map(c=>c.params.message),['t','unrelated-comment']);
 assert.deepEqual(db.prepare("SELECT commentId,state FROM task_dispatches WHERE commentId IN ('approved-comment','later-comment') ORDER BY seq").all(),[
  {commentId:'approved-comment',state:'pending'},{commentId:'later-comment',state:'pending'},
 ]);
});

for (const code of ['runtime_preparation_failed','restore_or_identity_failed']) {
 test('approval provenance survives '+code+' and a restart',async()=>{
  const {f,input,session}=await heldApproval();
  assert.equal(await f.control.resumeApproved(()=>f.conn,input),'reconciled');
  follow('later-comment'); task('unrelated','done'); follow('unrelated-comment','unrelated');
  if (code==='restore_or_identity_failed') session.archived=true;
  const control=code==='runtime_preparation_failed' ? f.create(async(_c,r,s)=>{
   if (r.commentId==='approved-comment') throw Error('synthetic runtime failure');
   return s;
  }) : f.control;
  await control.pump(f.conn);
  assert.equal(db.prepare("SELECT errorCode FROM task_dispatches WHERE commentId='approved-comment'").pluck().get(),code);
  assert.deepEqual(sends(f).map(c=>c.params.message),['t','unrelated-comment']);
  // Once unrelated work has finished, neither the failed approval nor later comments may reopen a closed task.
  const nextRun=f.conn.currentRunId;
  status('t','done'); status('unrelated','blocked'); session.archived=false;
  f.setHandler(m=>m==='agent.wait'?{runId:nextRun,status:'ok',endedAt:Date.now()}:undefined);
  await f.create().pump(f.conn);
  assert.deepEqual(sends(f).map(c=>c.params.message),['t','unrelated-comment']);
  assert.equal(db.prepare("SELECT status FROM tasks WHERE id='t'").pluck().get(),'done');
 });
}

test('an approval changed during runtime preparation is not submitted or bypassed',async()=>{
 const {f,input}=await heldApproval();
 assert.equal(await f.control.resumeApproved(()=>f.conn,input),'reconciled');
 follow('later-comment'); task('unrelated','done'); follow('unrelated-comment','unrelated');
 await f.create(async(_c,r,s)=>{
  if (r.commentId==='approved-comment') db.prepare("UPDATE comments SET content='withdrawn' WHERE id='approved-comment'").run();
  return s;
 }).pump(f.conn);
 assert.deepEqual(sends(f).map(c=>c.params.message),['t','unrelated-comment']);
});

async function archivedHandoff() {
 const env=await heldApproval();
 const {f,session}=env;
 db.prepare("INSERT INTO tasks(id,issueId,title,status) VALUES('handoff','HANDOFF','Approved continuation','todo')").run();
 Object.assign(session,{archived:true,archivedAt:Date.now(),archiveReason:'manual',lifecycleRevision:'archive-rev'});
 f.conn.gatewayVersion='2026.12.5';
 f.setHandler(undefined); // Old run is no longer observable by agent.wait.
 return {...env,input:{...env.input,successorTaskId:'handoff'}};
}

test('archive handoff retires the old task without replay and assigns the new task once',async()=>{
 const {f,saved,input}=await archivedHandoff();
 const taskState=(id:string)=>db.prepare('SELECT status,assigneeId FROM tasks WHERE id=?').get(id);
 assert.equal(await f.control.resumeApproved(()=>f.conn,input),'reconciled');
 assert.equal(await f.control.resumeApproved(()=>f.conn,input),'already_reconciled');
 assert.equal(await f.control.resumeApproved(()=>f.conn,{...input,successorTaskId:'next'}),'conflict');
 assert.deepEqual(taskState('t'),{status:'archived',assigneeId:null});
 assert.deepEqual(taskState('handoff'),{status:'todo',assigneeId:'a'});
 assert.deepEqual(row(),{...saved,state:'completed',errorCode:'operator_archived_for_successor'});
 assert.equal(db.prepare("SELECT runId FROM task_dispatches WHERE commentId='approved-comment'").pluck().get(),null);
 assert.equal(db.prepare("SELECT content FROM comments WHERE id='approved-comment'").pluck().get(),'approved');
 assert.equal(db.prepare("SELECT count(*) FROM task_dispatches WHERE taskId='handoff'").pluck().get(),1);
 assert.throws(()=>admitAssignment(db,{id:'t',status:'todo',assigneeId:'a',assigneeType:'agent'}),/retired/i);
 assert.equal(f.calls.filter(c=>c.method==='agent.wait' && c.params.timeoutMs===2000).length,0);
 f.setHandler((m,p)=>m==='sessions.describe' && p.key==='agent:test:clawtask:handoff' ? {session:null} : undefined);
 const restart=new RunControl(db,async(_c,m,p)=>{
  f.calls.push({method:m,params:p});
  if (m==='sessions.describe') return {session:null};
  if (m==='agent') return {runId:p.idempotencyKey,status:'accepted'};
 },()=>true,task=>task.id,()=>{},async(_c,_r,_s, _settings,creation)=>{
  creation.begin();creation.bind('new-session');return {sessionId:'new-session'};
 });
 await restart.pump(f.conn);
 assert.deepEqual(sends(f).map(c=>c.params.sessionKey),[saved.sessionKey,'agent:test:clawtask:handoff']);
 assert.equal(sends(f)[1].params.expectedExistingSessionId,'new-session');
 assert.equal(patches(f).length,0);
});

test('archive handoff fails closed on weak fence proof or changed successor and rolls back audit failure',async()=>{
 const {f,saved,input,session}=await archivedHandoff();
 for(const changes of [{archived:false},{archivedAt:0},{archiveReason:'automatic'},
     {lifecycleRevision:undefined},{activeRunIds:['child']},{sessionId:'wrong'}]) {
  f.setHandler(m=>m==='sessions.describe'?{session:{...session,...changes}}:undefined);
  assert.equal(await f.control.resumeApproved(()=>f.conn,input),'session_unverified');
 }
 f.setHandler(undefined);
 f.conn.gatewayVersion='2026.12.4';
 assert.equal(await f.control.resumeApproved(()=>f.conn,input),'session_unverified');
 f.conn.gatewayVersion='2026.12.5';
 f.setHandler(m=>{ if(m==='sessions.describe') status('handoff','blocked'); });
 assert.equal(await f.control.resumeApproved(()=>f.conn,input),'conflict');
 status('handoff','todo');f.setHandler(undefined);
 db.exec("CREATE TRIGGER refuse_archive BEFORE INSERT ON activity BEGIN SELECT RAISE(ABORT,'audit rejected'); END;");
 await assert.rejects(f.control.resumeApproved(()=>f.conn,input),/audit rejected/);
 assert.deepEqual(row(),saved);
 assert.equal(db.prepare("SELECT count(*) FROM task_dispatches WHERE taskId='handoff'").pluck().get(),0);
 assert.equal(f.conn.currentRunId,saved.runId);
});

test('describe uses the portable key-only Gateway contract first',async()=>{
 const f=fake();await f.control.pump(f.conn);
 const describe=f.calls.find(c=>c.method==='sessions.describe');
 assert.deepEqual(describe.params,{key:'agent:test:clawtask:t'});
});
test('describe retries with agentId only for a legacy Gateway contract',async()=>{
 const f=fake();
 f.setHandler((method,params)=>{
  if(method!=='sessions.describe') return;
  if (!('agentId' in params)) throw Error('agentId required');
  return {session:{sessionId:'legacy-session',hasActiveRun:false,archived:false}};
 });
 await f.control.pump(f.conn);
 const describes=f.calls.filter(c=>c.method==='sessions.describe');
 assert.deepEqual(describes[0].params,{key:'agent:test:clawtask:t'});
 assert.deepEqual(describes[1].params,{key:'agent:test:clawtask:t',agentId:'test'});
 assert.equal(sends(f).length,1);
});

test('wait timeout keeps ownership, stable key, and uses three bounded waits',async()=>{const f=fake();await f.control.pump(f.conn);assert.equal(f.conn.currentTaskId,'t');assert.equal(f.conn.currentRunId,row().id);assert.equal(row().state,'recovery');assert.equal(sends(f).length,1);assert.equal(f.calls.filter(c=>c.method==='agent.wait').length,3);assert.equal(sends(f)[0].params.idempotencyKey,row().id);});
test('long run completes after timeout without duplicate dispatch',async()=>{const f=fake();let waits=0;f.setHandler((m,p)=>{if(m==='agent.wait' && ++waits===2){status('t','done');return {runId:p.runId,status:'ok',endedAt:123};}});await f.control.pump(f.conn);assert.equal(sends(f).length,1);assert.equal(row().state,'completed');assert.equal(f.conn.currentTaskId,null);assert.equal(patches(f).length,1);});
test('lost terminal reply across restart holds the owner, early approval and other queued work',async()=>{
 const dbPath=path.join(root,'test.db');
 const receiptPath=path.join(root,'fake-gateway-terminal.json');
 const sessionKey='agent:test:clawtask:t';
 const revision='revision-1';
 const live=fake();
 live.get(sessionKey).lifecycleRevision=revision;
 let requestId='';
 live.setHandler((method,params)=>{
  if(method!=='agent.wait') return;
  const saved=row();
  assert.equal(saved.state,'running');
  assert.equal(params.runId,saved.id);
  const proposal=recordApprovalProposal(db,'t','a',{
   dispatchId:saved.id,runId:params.runId,action:'Publish reviewed checkpoint',scope:'Only the recorded branch',
   checkpoint:{kind:'git',ref:'refs/heads/reviewed',commit:'1'.repeat(40)},
  });
  assert.equal(proposal.kind,'created');
  if (!('request' in proposal)) throw Error('Expected persisted request');
  requestId=proposal.request.id;
  const decision=recordApprovalDecision(db,'t',requestId,'h','approved');
  assert.equal(decision.kind,'created');
  fs.writeFileSync(receiptPath,JSON.stringify({runId:params.runId,status:'ok',endedAt:123}));
  throw Error('fake link dropped before delivering terminal reply');
 });
 await live.control.pump(live.conn);
 const original=row();
 assert.equal(original.state,'recovery');
 assert.equal(original.errorCode,'wait_or_transport_failed');
 assert.equal(original.attempts,1);
 assert.equal(sends(live).length,1);
 assert.equal(sends(live)[0].params.idempotencyKey,original.id);
 follow('unrelated-comment');
 task('next');
 const next=db.prepare('SELECT * FROM tasks WHERE id=?').get('next');
 admitAssignment(db,next);
 const queued=()=>db.prepare("SELECT taskId,commentId,runId,state FROM task_dispatches WHERE id<>? ORDER BY seq").all(original.id);
 const pending=[
  {taskId:'t',commentId:'unrelated-comment',runId:null,state:'pending'},
  {taskId:'next',commentId:null,runId:null,state:'pending'},
 ];
 assert.deepEqual(queued(),pending);

 db.close();
 db=new Database(dbPath);
 db.pragma('foreign_keys=ON');
 const restarted=fake();
 Object.assign(restarted.get(sessionKey),{lifecycleRevision:revision,lastRunId:'not-the-owned-run',activeRunIds:[]});
 restarted.setHandler((method,params)=>{
  if(method!=='agent.wait') return;
  const receipt=JSON.parse(fs.readFileSync(receiptPath,'utf8'));
  assert.equal(receipt.runId,params.runId);
  // The fake retains the exact result, but the deployed contract does not expose it here.
  return {runId:params.runId,status:'timeout'};
 });
 // Explicit pumping consumes the persisted attempt budget; no real clock or network.
 for(let i=0;i<3;i++) await restarted.control.pump(restarted.conn);
 const held=row();
 assert.equal(held.id,original.id);
 assert.equal(held.runId,original.runId);
 assert.equal(held.state,'recovery');
 assert.equal(held.attempts,6);
 assert.equal(held.errorCode,'recovery_required');
 assert.deepEqual(restarted.calls.filter(c=>c.method==='agent.wait').map(c=>c.params.runId),Array(5).fill(original.runId));
 assert.equal(sends(restarted).length,0);
 assert.deepEqual(queued(),pending);
 assert.equal(db.prepare('SELECT count(*) FROM task_run_end_observations').pluck().get(),0);
 assert.deepEqual(db.prepare('SELECT requestId,actorId,decision FROM task_approval_decisions').get(),
  {requestId,actorId:'h',decision:'approved'});
 assert.equal(db.prepare("SELECT status FROM tasks WHERE id='t'").pluck().get(),'in_progress');
 assert.equal(db.prepare("SELECT sessionId FROM task_sessions WHERE taskId='t'").pluck().get(),'session-'+sessionKey);
});

test('a valid wait is durably recorded with the exact dispatch identity before releasing the owner',async()=>{
 const f=fake();
 f.setHandler((method,params)=>method==='agent.wait' ? {runId:params.runId,status:'error',startedAt:100,endedAt:123,error:'private output'} : undefined);
 await f.control.pump(f.conn);
 const saved=row();
 assert.equal(saved.state,'outcome_required');
 assert.equal(db.prepare("SELECT status FROM tasks WHERE id='t'").pluck().get(),'in_progress');
 db.close();db=new Database(path.join(root,'test.db'));
 const observation=db.prepare('SELECT * FROM task_run_end_observations').get() as Record<string,unknown>;
 assert.deepEqual(observation,{
  dispatchId:saved.id,runId:saved.id,agentId:'a',sessionKey:saved.sessionKey,sessionId:'session-'+saved.sessionKey,
  sessionRevision:null,status:'error',startedAt:100,endedAt:123,observedAt:observation.observedAt,
 });
 assert.ok(observation.observedAt);
 await f.create().pump(f.conn);
 assert.equal(sends(f).length,1);
 assert.equal(db.prepare('SELECT count(*) FROM task_run_end_observations').pluck().get(),1);
});

for (const [label, revision, expected] of [
 ['nonblank', 'revision-7', 'revision-7'],
 ['nonblank with surrounding whitespace', ' revision-7 ', ' revision-7 '],
 ['empty', '', null],
 ['whitespace-only', ' \t\n', null],
] as const) test('wait records the saved session revision: '+label,async()=>{
 const f=fake();await f.control.pump(f.conn);
 const saved=row();
 db.prepare('UPDATE task_dispatches SET runtimeSessionRevision=? WHERE id=?').run(revision,saved.id);
 f.setHandler((method,params)=>method==='agent.wait' ? {runId:params.runId,status:'ok',endedAt:123} : undefined);
 await f.create().pump(f.conn);
 assert.equal(row().state,'outcome_required');
 assert.deepEqual(db.prepare('SELECT sessionRevision FROM task_run_end_observations WHERE dispatchId=?').get(saved.id),
  {sessionRevision:expected});
});

for (const start of [{}, {startedAt:null}, {startedAt:123}]) test('wait records an optional or valid start '+JSON.stringify(start),async()=>{
 const f=fake();
 f.setHandler((method,params)=>method==='agent.wait' ? {runId:params.runId,status:'ok',endedAt:123,...start} : undefined);
 await f.control.pump(f.conn);
 assert.equal(row().state,'outcome_required');
 assert.equal(row().attempts,1);
 assert.deepEqual(db.prepare('SELECT startedAt,endedAt FROM task_run_end_observations').get(),
  {startedAt:start.startedAt ?? null,endedAt:123});
});

test('a matching restart consumes one wait per pump without recording evidence or handing off',async()=>{
 const f=fake();task('next','done');
 f.setHandler((method,params)=>method==='agent.wait' ? {
  runId:params.runId,status:'error',stopReason:'restart',startedAt:100,endedAt:123,
 } : undefined);
 await f.control.pump(f.conn);
 const saved=row();
 assert.equal(saved.state,'recovery');
 assert.equal(saved.attempts,1);
 follow('later','next');
 for (let pump=2;pump<=3;pump++) {
  await f.create().pump(f.conn);
  assert.equal(row().id,saved.id);
  assert.equal(row().state,'recovery');
  assert.equal(row().attempts,pump);
  assert.equal(f.conn.currentTaskId,'t');
  assert.equal(f.conn.currentRunId,saved.runId);
  assert.equal(f.calls.filter(c=>c.method==='agent.wait').length,pump);
  assert.equal(sends(f).length,1);
  assert.equal(patches(f).length,0);
  assert.equal(db.prepare('SELECT count(*) FROM task_run_end_observations').pluck().get(),0);
  assert.equal(db.prepare("SELECT state FROM task_dispatches WHERE commentId='later'").pluck().get(),'pending');
 }
});

test('incomplete, pending or malformed waits do not record evidence or release the slot',async()=>{
 const f=fake();task('next');await f.control.pump(f.conn);
 const replies=[{endedAt:Infinity},{endedAt:0},{pendingError:true},{yielded:'unknown'},{status:'timeout'},
  ...[124,0,-1,1.5,Infinity,Number.MAX_SAFE_INTEGER+1,'100',false].map(startedAt=>({startedAt}))];
 for(const reply of replies){
  db.prepare('UPDATE task_dispatches SET attempts=0 WHERE taskId=?').run('t');
  f.setHandler((method,params)=>method==='agent.wait' ? {runId:params.runId,status:'ok',endedAt:123,...reply} : undefined);
  await f.create().pump(f.conn);
  assert.equal(row().state,'recovery',JSON.stringify(reply));
  assert.equal(sends(f).length,1);
 }
 assert.equal(db.prepare('SELECT count(*) FROM task_run_end_observations').pluck().get(),0);
});

test('failure to durably record wait evidence retains the run and cannot start the next task',async()=>{
 const f=fake();task('next');await f.control.pump(f.conn);
 const saved=row();
 f.setHandler((method,params)=>method==='agent.wait' ? {runId:params.runId,status:'ok',endedAt:123} : undefined);
 db.exec("CREATE TRIGGER reject_observation BEFORE INSERT ON task_run_end_observations BEGIN SELECT RAISE(ABORT,'synthetic crash'); END");
 await f.create().pump(f.conn);
 assert.equal(row().state,'recovery');assert.equal(row().id,saved.id);assert.equal(f.conn.currentRunId,saved.id);
 assert.equal(row().errorCode,'wait_observation_store_failed');
 assert.equal(sends(f).length,1);
 assert.equal(db.prepare('SELECT count(*) FROM task_run_end_observations').pluck().get(),0);
});

test('a legacy dispatch without its bound session cannot record a terminal observation',async()=>{
 const f=fake();await f.control.pump(f.conn);const saved=row();
 db.prepare('DELETE FROM task_sessions WHERE taskId=?').run('t');
 task('next');
 f.setHandler((method,params)=>method==='agent.wait' ? {runId:params.runId,status:'ok',endedAt:123} : undefined);
 await f.create().pump(f.conn);
 assert.equal(row().id,saved.id);assert.equal(row().state,'recovery');assert.equal(row().errorCode,'terminal_identity_unverified');
 assert.equal(sends(f).length,1);
 assert.equal(db.prepare('SELECT count(*) FROM task_run_end_observations').pluck().get(),0);
});

test('terminal run without task outcome is reported and not repeated',async()=>{const f=fake();f.setHandler((m,p)=>m==='agent.wait'?{runId:p.runId,status:'ok',endedAt:123}:undefined);await f.control.pump(f.conn);await f.control.pump(f.conn);assert.equal(row().state,'outcome_required');assert.equal(row().errorCode,'terminal_without_task_outcome');assert.equal(sends(f).length,1);});
test('busy agent retains two ordered followups on another task',async()=>{const f=fake();await f.control.pump(f.conn);task('other','done');follow('c1','other');follow('c2','other');await f.control.pump(f.conn);assert.equal(f.conn.currentTaskId,'t');assert.equal(sends(f).length,1);assert.deepEqual((db.prepare("SELECT commentId FROM task_dispatches WHERE state='pending' ORDER BY seq").all() as any[]).map(r=>r.commentId),['c1','c2']);});
test('followups share completion path, retain FIFO order, and release locks',async()=>{status('t','done');follow('c1');follow('c2');const f=fake();f.setHandler((m,p)=>{if(m==='agent.wait'){status('t','done');return {runId:p.runId,status:'ok',endedAt:123};}});await f.control.pump(f.conn);assert.deepEqual(sends(f).map(c=>c.params.message),['c1','c2']);assert.equal(f.conn.currentTaskId,null);assert.equal((db.prepare("SELECT count(*) n FROM task_dispatches WHERE state='completed'").get() as any).n,2);assert.equal(patches(f).length,1);});
test('unknown acceptance is persisted and restart never resubmits',async()=>{const f=fake();f.setHandler(m=>{if(m==='agent')throw Error('lost ack');});await f.control.pump(f.conn);const id=row().id;assert.equal(row().state,'recovery');f.setHandler(undefined);const restarted=f.create();f.conn.currentTaskId=null;f.conn.currentRunId=null;await restarted.pump(f.conn);assert.equal(row().id,id);assert.equal(sends(f).length,1);assert.equal(f.conn.currentRunId,id);});
test('restart recovers pending followups with their saved dispatch key',async()=>{status('t','done');follow('c');const id=row().id;const f=fake();await f.create().pump(f.conn);assert.equal(sends(f)[0].params.idempotencyKey,id);assert.equal(row().commentId,'c');});
test('connection loss retains ownership and reconnect waits for the same run',async()=>{const f=fake();f.setHandler(m=>{if(m==='agent.wait'){f.disconnect();throw Error('socket lost');}});await f.control.pump(f.conn);const id=row().runId;f.reconnect();f.setHandler(undefined);await f.control.pump(f.conn);assert.equal(row().runId,id);assert.equal(sends(f).length,1);});
test('wait recovery budget persists across notifications and restarts',async()=>{const f=fake();await f.control.pump(f.conn);await f.create().pump(f.conn);await f.create().pump(f.conn);assert.equal(row().attempts,6);assert.equal(row().errorCode,'recovery_required');assert.equal(sends(f).length,1);});
test('mismatched and yielded wait results cannot release ownership',async()=>{const f=fake();f.setHandler((m,p)=>m==='agent.wait'?{runId:p.runId,status:'ok',endedAt:123,yielded:true}:undefined);await f.control.pump(f.conn);assert.equal(row().state,'recovery');assert.equal(f.conn.currentTaskId,'t');});
test('blocked, backlog, done and archived tasks are excluded from initial queue',async()=>{status('t','blocked');task('b','backlog');task('d','done');task('x','archived');const f=fake();await f.control.pump(f.conn);assert.equal(sends(f).length,0);});
test('next queued task starts after terminal outcome',async()=>{task('other');const f=fake();f.setHandler((m,p)=>{if(m==='agent.wait'){status(f.conn.currentTaskId,'done');return {runId:p.runId,status:'ok',endedAt:123};}});await f.control.pump(f.conn);assert.equal(sends(f).length,2);assert.equal(f.conn.currentTaskId,null);});
test('done during active owned run cannot archive',async()=>{const f=fake();await f.control.pump(f.conn);status('t','done');f.control.statusChanged(db.prepare('SELECT * FROM tasks WHERE id=?').get('t'));await f.control.cleanup(f.conn,'t');assert.equal(patches(f).length,0);});
test('idle done schedules cleanup and repeated checks archive once',async()=>{status('t','done');const f=fake();f.control.statusChanged(db.prepare('SELECT * FROM tasks WHERE id=?').get('t'));await f.control.cleanup(f.conn,'t');await f.control.cleanup(f.conn,'t');assert.equal(patches(f).length,1);assert.equal((db.prepare('SELECT status FROM tasks WHERE id=?').get('t') as any).status,'done');});
test('gateway active or queued state prevents idle cleanup',async()=>{status('t','done');const f=fake();f.get('agent:test:clawtask:t').hasActiveRun=true;f.control.statusChanged(db.prepare('SELECT * FROM tasks WHERE id=?').get('t'));await f.control.cleanup(f.conn,'t');assert.equal(patches(f).length,0);});
test('Gateway session status is accepted when hasActiveRun is omitted',async()=>{const f=fake();f.setHandler(m=>m==='sessions.describe'?{session:{sessionId:'status-session',status:'done',archived:false}}:undefined);await f.control.pump(f.conn);assert.equal(sends(f).length,1);assert.equal(row().state,'recovery');});
test('archive and restore preserve original identity and restore before dispatch',async()=>{status('t','done');const f=fake();f.control.statusChanged(db.prepare('SELECT * FROM tasks WHERE id=?').get('t'));await f.control.cleanup(f.conn,'t');follow('c');await f.control.pump(f.conn);const restore=f.calls.findIndex(c=>c.method==='sessions.patch' && !c.params.archived),send=f.calls.findIndex(c=>c.method==='agent');assert.ok(restore>=0 && restore<send);assert.equal(patches(f)[0].params.expectedSessionId,patches(f)[1].params.expectedSessionId);assert.equal(sends(f)[0].params.sessionKey,'agent:test:clawtask:t');});
test('restore failure keeps task done and pending followup, starts no run',async()=>{status('t','done');follow('c');const f=fake();f.get('agent:test:clawtask:t').archived=true;f.setHandler((m,p)=>{if(m==='sessions.patch' && !p.archived)throw Error('restore failed');});await f.control.pump(f.conn);assert.equal(sends(f).length,0);assert.equal(row().state,'pending');assert.equal((db.prepare('SELECT status FROM tasks WHERE id=?').get('t') as any).status,'done');});
test('reopened unarchived session can record a proposal after failed cleanup, then archive on completion', async()=>{
 const f=fake();
 const session=f.get('agent:test:clawtask:t');
 session.lifecycleRevision='revision-followup';
 const taskRow=()=>db.prepare('SELECT * FROM tasks WHERE id=?').get('t') as {status:string};
 const cleanupRow=()=>db.prepare('SELECT cleanupPending,cleanupAttempts,errorCode FROM task_sessions WHERE taskId=?').get('t');
 status('t','done');
 f.control.statusChanged(taskRow());
 f.setHandler(m=>{if(m==='sessions.patch')throw Error('archive failed');});
 await f.control.cleanup(f.conn,'t');
 const failed={cleanupPending:1,cleanupAttempts:1,errorCode:'archive_failed'};
 assert.deepEqual(cleanupRow(),failed);
 assert.equal(session.archived,false);

 let result: ReturnType<typeof recordApprovalProposal> | undefined;
 f.setHandler((m,p)=>{
  if(m!=='agent.wait')return;
  const dispatch=row();
  assert.equal(taskRow().status,'in_progress');
  assert.equal(dispatch.state,'running');
  assert.equal(dispatch.runId,p.runId);
  result=recordApprovalProposal(db,'t','a',{
   dispatchId:dispatch.id,runId:p.runId,action:'Publish reviewed commit',scope:'One branch',
   checkpoint:{kind:'git',ref:'refs/heads/reviewed',commit:'1'.repeat(40)},
  });
  assert.deepEqual(cleanupRow(),failed);
  status('t','done');
  return {runId:p.runId,status:'ok',endedAt:123};
 });
 follow('after-failed-archive');
 await f.control.pump(f.conn);
 assert.equal(result?.kind,'created');
 if(result?.kind==='created') {
  assert.equal(result.request.sessionId,session.sessionId);
  assert.equal(result.request.sessionRevision,'revision-followup');
 }
 assert.equal(row().state,'completed');
 assert.equal(sends(f).length,1);
 assert.deepEqual(patches(f).map(call=>call.params.archived),[true,true]);
 assert.equal(session.archived,true);
 assert.deepEqual(cleanupRow(),{cleanupPending:0,cleanupAttempts:2,errorCode:null});
});
test('missing session on followup is explicit recovery, never replacement creation',async()=>{status('t','done');follow('c');const f=fake();f.setHandler(m=>m==='sessions.describe'?{session:null}:undefined);await f.control.pump(f.conn);assert.equal(sends(f).length,0);assert.equal(row().errorCode,'restore_or_identity_failed');assert.equal(patches(f).length,0);});
test('changed session identity cannot mutate the replacement',async()=>{status('t','done');const f=fake();f.control.statusChanged(db.prepare('SELECT * FROM tasks WHERE id=?').get('t'));await f.control.cleanup(f.conn,'t');follow('c');f.get('agent:test:clawtask:t').sessionId='replacement';await f.control.pump(f.conn);assert.equal(sends(f).length,0);assert.equal(patches(f).length,1);assert.equal(row().state,'pending');});
test('comment during archive is retained and then restored before submission',async()=>{status('t','done');const f=fake();f.control.statusChanged(db.prepare('SELECT * FROM tasks WHERE id=?').get('t'));f.setHandler((m,p)=>{if(m==='sessions.patch' && p.archived)follow('during');});await f.control.cleanup(f.conn,'t');assert.equal(row().state,'pending');await f.control.pump(f.conn);assert.equal(sends(f).length,1);assert.equal(patches(f)[1].params.archived,false);});
test('comment admitted during describe prevents archive',async()=>{status('t','done');const f=fake();f.control.statusChanged(db.prepare('SELECT * FROM tasks WHERE id=?').get('t'));f.setHandler(m=>{if(m==='sessions.describe')follow('during');});await f.control.cleanup(f.conn,'t');assert.equal(patches(f).length,0);assert.equal(row().state,'pending');});
test('archive failure remains done and cleanup retries are bounded across restart',async()=>{status('t','done');const f=fake();f.control.statusChanged(db.prepare('SELECT * FROM tasks WHERE id=?').get('t'));f.setHandler(m=>{if(m==='sessions.patch')throw Error('archive failed');});for(let i=0;i<5;i++)await f.create().cleanup(f.conn,'t');assert.equal(patches(f).length,3);const s=db.prepare('SELECT * FROM task_sessions').get() as any;assert.equal(s.cleanupPending,1);assert.equal(s.cleanupAttempts,3);assert.equal(s.errorCode,'archive_failed');});
test('cleanup restart only recovers tracked sessions, never historical done tasks',async()=>{status('t','done');task('historic','done');const f=fake();f.control.statusChanged(db.prepare('SELECT * FROM tasks WHERE id=?').get('t'));await f.create().pump(f.conn);assert.equal(patches(f).length,1);assert.equal(patches(f)[0].params.key,'agent:test:clawtask:t');});
test('concurrent cleanup requests serialize to a single archive',async()=>{status('t','done');const f=fake();f.control.statusChanged(db.prepare('SELECT * FROM tasks WHERE id=?').get('t'));await Promise.all([f.control.cleanup(f.conn,'t'),f.control.cleanup(f.conn,'t')]);assert.equal(patches(f).length,1);});
test('old wait callback cannot release a newer run owner',async()=>{const f=fake();const gate=deferred();f.setHandler((m,p)=>m==='agent.wait'?gate.promise:undefined);const pumping=f.control.pump(f.conn);while(!f.calls.some(c=>c.method==='agent.wait'))await new Promise(r=>setImmediate(r));f.conn.currentRunId='newer';gate.resolve({runId:row().runId,status:'ok',endedAt:123});await pumping;assert.equal(f.conn.currentRunId,'newer');assert.equal(row().state,'running');});
test('atomic followup admission rolls back comment if outbox cannot persist',()=>{db.exec('DROP TABLE task_dispatches');assert.throws(()=>follow('c'));assert.equal((db.prepare('SELECT count(*) n FROM comments').get() as any).n,0);});

test('concurrent admission during a queue-owned archive is woken after cleanup',async()=>{
 const f=fake();let injected=false;
 f.setHandler((m,p)=>{if(m==='agent.wait'){status('t','done');return {runId:p.runId,status:'ok',endedAt:123};}if(m==='sessions.patch' && p.archived && !injected){injected=true;follow('late');void f.control.pump(f.conn);}});
 await f.control.pump(f.conn);assert.deepEqual(sends(f).map(c=>c.params.message),['t','late']);assert.equal(row().state,'completed');assert.equal(f.conn.currentTaskId,null);
});
test('missing active-state contract is never interpreted as idle',async()=>{
 status('t','done');const f=fake();f.control.statusChanged(db.prepare('SELECT * FROM tasks WHERE id=?').get('t'));
 f.setHandler(m=>m==='sessions.describe'?{session:{sessionId:'s',archived:false}}:undefined);
 await f.control.cleanup(f.conn,'t');assert.equal(patches(f).length,0);assert.equal((db.prepare('SELECT * FROM task_sessions').get() as any).errorCode,'archive_failed');
});
test('historical uncertain accepted run cannot bind and archive a replacement identity',async()=>{
 // New submissions bind identity before execution. Seed a pre-migration uncertain
 // owner to retain the original negative recovery guarantee for historical work.
 db.prepare("INSERT INTO task_sessions(taskId,agentId,sessionKey) VALUES('t','a','agent:test:clawtask:t')").run();
 db.prepare("INSERT INTO task_dispatches(id,taskId,agentId,sessionKey,runId,state) VALUES('saved','t','a','agent:test:clawtask:t','saved','recovery')").run();
 const f=fake();f.setHandler((m,p)=>{if(m==='agent.wait'){status('t','done');return {runId:p.runId,status:'ok',endedAt:123};}});
 await f.create().pump(f.conn);assert.equal(patches(f).length,0);assert.equal((db.prepare('SELECT * FROM task_sessions').get() as any).sessionId,null);assert.equal(sends(f).length,0);
});
test('wait for a different run ID cannot release task ownership',async()=>{
 const f=fake();f.setHandler(m=>m==='agent.wait'?{runId:'other',status:'ok',endedAt:123}:undefined);await f.control.pump(f.conn);assert.equal(row().state,'recovery');assert.equal(f.conn.currentRunId,row().runId);
});

test('submission carries backend expectedExistingSessionId after restore',async()=>{status('t','done');follow('c');const f=fake();f.get('agent:test:clawtask:t').archived=true;await f.control.pump(f.conn);assert.equal(sends(f)[0].params.expectedExistingSessionId,f.get('agent:test:clawtask:t').sessionId);});
test('another task followups start only after the active task releases its owner',async()=>{
 const f=fake();task('other','done');const gate=deferred();let first=true;
 f.setHandler((m,p)=>{if(m==='agent.wait'){if(first){first=false;return gate.promise;}status('other','done');return {runId:p.runId,status:'ok',endedAt:123};}});
 const running=f.control.pump(f.conn);while(!f.calls.some(c=>c.method==='agent.wait'))await new Promise(r=>setImmediate(r));
 follow('c1','other');follow('c2','other');await f.control.pump(f.conn);assert.equal(f.conn.currentTaskId,'t');assert.equal(sends(f).length,1);
 status('t','done');gate.resolve({runId:row().runId,status:'ok',endedAt:123});await running;assert.deepEqual(sends(f).map(c=>c.params.message),['t','c1','c2']);assert.equal(f.conn.currentTaskId,null);
});


// Vocabulary verified against OpenClaw's terminal predicate and active projection.
const terminalStatuses = ['done','failed','interrupted','killed','timeout'];
const activityCases: {name:string; evidence:Record<string,unknown>; idle:boolean}[] = [
 ...terminalStatuses.map(status=>({name:status,evidence:{status},idle:true})),
 ...['queued','running'].map(status=>({name:status,evidence:{status},idle:false})),
 {name:'legacy idle',evidence:{hasActiveRun:false},idle:true},
 {name:'legacy busy',evidence:{hasActiveRun:true},idle:false},
 ...[false,true].flatMap(hasActiveRun=>[
  {name:'agreeing boolean '+hasActiveRun,evidence:{hasActiveRun,status:hasActiveRun?'running':'done'},idle:!hasActiveRun},
  {name:'conflicting boolean '+hasActiveRun,evidence:{hasActiveRun,status:hasActiveRun?'done':'running'},idle:false},
 ]),
 ...[{}, {status:''}, {status:'unknown'}, {status:'future-state'}, {status:'idle'}, {status:null}, {status:42}, {hasActiveRun:'false'},
 {hasActiveRun:false,status:'unknown'}, {hasActiveRun:false,status:''}, {hasActiveRun:null,status:'done'}]
 .map((evidence,i)=>({name:'ambiguous '+i+' '+JSON.stringify(evidence),evidence,idle:false})),
];
for (const sample of activityCases) {
 for (const operation of ['archive','restore'] as const) test(operation+': activity evidence '+sample.name,async()=>{
  status('t','done');const f=fake();const key='agent:test:clawtask:t';
  f.control.statusChanged(db.prepare('SELECT * FROM tasks WHERE id=?').get('t'));
  db.prepare('UPDATE task_sessions SET sessionId=? WHERE taskId=?').run('original','t');
  const session=f.get(key);session.sessionId='original';session.archived=operation==='restore';
  delete session.hasActiveRun;Object.assign(session,sample.evidence);
  if(operation==='restore')follow('evidence-comment');
  const before=row();
  if(operation==='archive')await f.control.cleanup(f.conn,'t');else await f.control.pump(f.conn);
  assert.equal(patches(f).length,sample.idle?1:0);
  assert.equal(sends(f).length,sample.idle && operation==='restore'?1:0);
  const saved=db.prepare('SELECT * FROM task_sessions WHERE taskId=?').get('t') as any;
  assert.equal(saved.sessionKey,key);assert.equal(saved.sessionId,'original');assert.equal(saved.agentId,'a');
  if(!sample.idle){
   assert.equal((db.prepare('SELECT status FROM tasks WHERE id=?').get('t') as any).status,'done');
   assert.equal(saved.cleanupPending,1);assert.equal(f.conn.currentRunId,null);
   if(operation==='restore'){
    assert.equal(row().id,before.id);assert.equal(row().commentId,'evidence-comment');assert.equal(row().state,'pending');
    assert.equal(row().runId,before.runId);assert.equal(row().agentId,before.agentId);assert.equal(row().attempts,0);
   }
  }
 });
}
for(const failure of ['transport','unauthorized']) for(const operation of ['archive','restore']) test(operation+': '+failure+' describe fails closed',async()=>{
 status('t','done');const f=fake();f.control.statusChanged(db.prepare('SELECT * FROM tasks WHERE id=?').get('t'));
 db.prepare('UPDATE task_sessions SET sessionId=? WHERE taskId=?').run('original','t');
 if(operation==='restore')follow('failure-comment');
 f.setHandler(m=>{if(m==='sessions.describe')throw Error(failure);});
 if(operation==='archive')await f.control.cleanup(f.conn,'t');else await f.control.pump(f.conn);
 assert.equal(patches(f).length,0);assert.equal(sends(f).length,0);
 const saved=db.prepare('SELECT * FROM task_sessions').get() as any;
 assert.equal(saved.sessionId,'original');assert.equal(saved.cleanupPending,1);assert.equal(saved.agentId,'a');
 assert.equal((db.prepare('SELECT status FROM tasks WHERE id=?').get('t') as any).status,'done');
 if(operation==='restore'){assert.equal(row().state,'pending');assert.equal(row().commentId,'failure-comment');}
});
