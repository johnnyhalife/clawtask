import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import Database from 'better-sqlite3';
import bcrypt from 'bcryptjs';
import { NextRequest } from 'next/server';
import { POST as decideRoute } from '../src/app/api/v1/tasks/[id]/approval-requests/[requestId]/decision/route';
import { GET, POST } from '../src/app/api/v1/tasks/[id]/approval-requests/route';
import { POST as statusRoute } from '../src/app/api/v1/tasks/[id]/status/route';
import { POST as retireRoute } from '../src/app/api/v1/tasks/[id]/retire-dispatch/route';
import { addSseWriter } from '../src/lib/sse';

const schema = fs.readFileSync('src/db/schema.sql', 'utf8');
const identity = { dispatchId: 'run-1', runId: 'run-1' };
const proposal = {
  ...identity,
  action: 'Publish the reviewed commit',
  scope: 'Update only the named review branch if the remote head is unchanged',
  checkpoint: { kind: 'git', ref: 'refs/heads/reviewed', commit: '1'.repeat(40) },
};
const tokenHash = (key: string) => bcrypt.hashSync(key, 4);
let db: Database.Database;
let root: string;
let databaseFile: string;
const operatorSecret = 'unique-synthetic-test-operator-secret';
const props = (id = 'TEST-001') => ({ params: Promise.resolve({ id }) });
const request = (method: string, token?: string, body?: unknown) => new NextRequest('http://localhost/api', {
  method,
  headers: token ? { authorization: 'Bearer ' + token, 'content-type': 'application/json' } : undefined,
  body: body === undefined ? undefined : JSON.stringify(body),
});
const post = (body: unknown = proposal, token = 'owner-key', task = 'TEST-001') => POST(request('POST', token, body), props(task));
const get = (token: string) => GET(request('GET', token), props());

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'clawtask-approval-'));
  databaseFile = path.join(root, 'test.db');
  db = new Database(databaseFile);
  db.exec(schema);
  db.exec("INSERT INTO humans(id,name,displayName) VALUES ('human','operator','Operator')");
  const agent = db.prepare('INSERT INTO agents(id,openclawAgentId,displayName,apiKeyHash) VALUES(?,?,?,?)');
  agent.run('owner','one','Owner',tokenHash('owner-key'));
  agent.run('other','two','Other',tokenHash('other-key'));
  db.prepare("INSERT INTO external_systems(id,name,apiKeyHash) VALUES ('external','External',?)").run(tokenHash('external-key'));
  db.exec("INSERT INTO tasks(id,issueId,title,status,assigneeId,assigneeType) VALUES ('task','TEST-001','Review','in_progress','owner','agent'),('other-task','TEST-002','Unrelated','in_progress','owner','agent')");
  db.exec("INSERT INTO task_dispatches(id,taskId,agentId,sessionKey,runId,state,runtimeSessionRevision) VALUES ('run-1','task','owner','agent:one:clawtask:task','run-1','running','revision-1')");
  db.exec("INSERT INTO task_sessions(taskId,agentId,sessionKey,sessionId) VALUES ('task','owner','agent:one:clawtask:task','session-1')");
  process.env.CLAWTASK_UI_TOKEN = 'human-key';
  process.env.CLAWTASK_APPROVAL_TOKEN = operatorSecret;
  globalThis.__clawtask_db = db;
  globalThis.__clawtask_adapter = { notifyTaskState: async () => {} } as unknown as NonNullable<typeof globalThis.__clawtask_adapter>;
});

afterEach(() => {
  globalThis.__clawtask_db = undefined;
  globalThis.__clawtask_adapter = undefined;
  delete process.env.CLAWTASK_UI_TOKEN;
  delete process.env.CLAWTASK_APPROVAL_TOKEN;
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('owning agent records an immutable proposal; restart does not grant approval or alter the queue', async () => {
  const response = await post();
  assert.equal(response.status, 201);
  const { data: created } = await response.json();
  assert.deepEqual(created, {
    ...proposal, id: created.id, taskId: 'task', agentId: 'owner',
    sessionKey: 'agent:one:clawtask:task', sessionId: 'session-1',
    sessionRevision: 'revision-1', state: 'proposed', createdAt: created.createdAt,
  });
  assert.ok(created.id && created.createdAt);
  db.close();
  db = new Database(databaseFile);
  db.exec(schema);
  globalThis.__clawtask_db = db;
  const listed = await GET(request('GET','human-key'),props());
  assert.equal(listed.status,200);
  assert.deepEqual((await listed.json()).data, [{ ...created, decisionAvailable: true }]);
  assert.equal(db.prepare('SELECT count(*) FROM task_dispatches').pluck().get(),1);
  assert.equal(db.prepare('SELECT state FROM task_dispatches').pluck().get(),'running');
  assert.equal(db.prepare("SELECT status FROM tasks WHERE id='task'").pluck().get(),'in_progress');
  assert.equal(db.prepare('SELECT count(*) FROM comments').pluck().get(),0);
});

test('concurrent retries reuse one request; changes cannot replace its action, scope or checkpoint', async () => {
  const responses = await Promise.all([post(),post()]);
  assert.deepEqual(responses.map(r=>r.status).sort(),[200,201]);
  const receipts = await Promise.all(responses.map(r=>r.json()));
  assert.deepEqual(receipts[0],receipts[1]);
  assert.equal((await post({...proposal,scope:'A broader scope'})).status,409);
  assert.equal((await post({...proposal,checkpoint:{...proposal.checkpoint,commit:'2'.repeat(40)}})).status,409);
  assert.equal(db.prepare('SELECT count(*) FROM task_approval_requests').pluck().get(),1);
});

test('only first creation writes audit activity and broadcasts after commit', async () => {
  const notifications: boolean[] = [];
  const unsubscribe = addSseWriter(event => {
    if (event.type === 'activity.added') notifications.push(db.inTransaction);
  });
  try {
    assert.equal((await post({...proposal,runId:'wrong'})).status,409);
    assert.equal((await post(proposal,'other-key')).status,403);
    assert.equal(db.prepare('SELECT count(*) FROM activity').pluck().get(),0);
    const responses = await Promise.all([post(),post()]);
    assert.deepEqual(responses.map(r=>r.status).sort(),[200,201]);
    const { data: created } = await responses[0].json();
    assert.equal((await post({...proposal,scope:'Different scope'})).status,409);
    assert.deepEqual(db.prepare('SELECT taskId,actorId,actorType,verb,meta FROM activity').all(), [{
      taskId: 'task', actorId: 'owner', actorType: 'agent', verb: 'approval_proposed',
      meta: JSON.stringify({ requestId: created.id }),
    }]);
    assert.deepEqual(notifications,[false]);
  } finally {
    unsubscribe();
  }
});

test('a failed activity insert rolls back the proposal', async () => {
  db.exec("CREATE TRIGGER fail_approval_activity BEFORE INSERT ON activity BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END");
  await assert.rejects(post(), /audit unavailable/);
  assert.equal(db.prepare('SELECT count(*) FROM task_approval_requests').pluck().get(),0);
  assert.equal(db.prepare('SELECT count(*) FROM activity').pluck().get(),0);
});

test('after reassignment the new assignee sees only their own request and humans see both', async () => {
  const historical = await post();
  assert.equal(historical.status,201);
  const { data: first } = await historical.json();
  db.exec(
    "UPDATE task_dispatches SET state='completed' WHERE id='run-1'; " +
    "UPDATE tasks SET assigneeId='other' WHERE id='task'; " +
    "UPDATE task_sessions SET agentId='other',sessionKey='agent:two:clawtask:task',sessionId='session-2' WHERE taskId='task'; " +
    "INSERT INTO task_dispatches(id,taskId,agentId,sessionKey,runId,state,runtimeSessionRevision) VALUES ('run-2','task','other','agent:two:clawtask:task','run-2','running','revision-2')",
  );
  const current = await post({...proposal,dispatchId:'run-2',runId:'run-2'},'other-key');
  assert.equal(current.status,201);
  const { data: second } = await current.json();
  const assigned = await get('other-key');
  assert.equal(assigned.status,200);
  assert.deepEqual((await assigned.json()).data,[{ ...second, decisionAvailable: true }]);
  assert.equal((await get('owner-key')).status,403);
  const human = await get('human-key');
  assert.equal(human.status,200);
  assert.deepEqual(new Set((await human.json()).data),new Set([
    { ...first, decisionAvailable: false }, { ...second, decisionAvailable: true },
  ]));
});

test('requires the authorized actor and the exact task, dispatch, and run', async () => {
  assert.equal((await POST(request('POST',undefined,proposal),props())).status,401);
  for (const token of ['human-key','other-key','external-key']) assert.equal((await post(proposal,token)).status,403);
  assert.equal((await GET(request('GET','external-key'),props())).status,403);
  assert.equal((await GET(request('GET','other-key'),props())).status,403);
  for (const body of [{...proposal,dispatchId:'wrong'}, {...proposal,runId:'wrong'}]) assert.equal((await post(body)).status,409);
  assert.equal((await post(proposal,'owner-key','TEST-002')).status,409);
  assert.equal((await post(proposal,'owner-key','missing')).status,404);
  assert.equal(db.prepare('SELECT count(*) FROM task_approval_requests').pluck().get(),0);
});

test('refuses stale run, missing revision, mismatched session binding and closed task', async () => {
  db.exec("UPDATE task_dispatches SET state='recovery'");
  assert.equal((await post()).status,409);
  db.exec("UPDATE task_dispatches SET state='running',runtimeSessionRevision=NULL");
  assert.equal((await post()).status,409);
  db.exec("UPDATE task_dispatches SET runtimeSessionRevision='   '");
  assert.equal((await post()).status,409);
  db.exec("UPDATE task_dispatches SET runtimeSessionRevision='revision-1'; UPDATE task_sessions SET sessionKey='replacement'");
  assert.equal((await post()).status,409);
  db.exec("UPDATE task_sessions SET sessionKey='agent:one:clawtask:task',creationPending=1,cleanupPending=1");
  assert.equal((await post()).status,409);
  db.exec("UPDATE task_sessions SET creationPending=0; UPDATE tasks SET status='done' WHERE id='task'");
  assert.equal((await post()).status,409);
  assert.equal(db.prepare('SELECT count(*) FROM task_approval_requests').pluck().get(),0);
});

test('malformed input cannot persist a request or supply its own decision or identity', async () => {
  for (const body of [null, [], {...proposal, state:'approved'}, {...proposal,sessionId:'replacement'}, {...proposal,scope:''},
    {...proposal,checkpoint:null}, {...proposal,checkpoint:{...proposal.checkpoint,commit:'abcdef'}},
    {...proposal,checkpoint:{...proposal.checkpoint,ref:'HEAD'}}, {...proposal,checkpoint:{...proposal.checkpoint,ref:'refs/heads/../bad'}}]) {
    assert.equal((await post(body)).status,400,JSON.stringify(body));
  }
  assert.equal(db.prepare('SELECT count(*) FROM task_approval_requests').pluck().get(),0);
});

test('detached retirement and replay require the human bearer and independent operator credential', async () => {
  const calls: unknown[] = [];
  globalThis.__clawtask_adapter = { retireDispatch: async (input: unknown) => {
    calls.push(input);
    return calls.length === 1 ? 'reconciled' : 'already_reconciled';
  } } as unknown as NonNullable<typeof globalThis.__clawtask_adapter>;
  const body = { dispatchId:'run-1', runId:'run-1', expectedLifecycleRevision:'r-archive', cancelPendingDispatchIds:[] };
  const retire = (token: string | undefined, operator: string | undefined) => {
    const req = request('POST',token,body);
    if (operator) req.headers.set('x-clawtask-approval-token',operator);
    return retireRoute(req,props());
  };
  assert.equal((await retire(undefined,operatorSecret)).status,401);
  for (const token of ['owner-key','external-key']) assert.equal((await retire(token,operatorSecret)).status,403);
  assert.equal((await retire('human-key',undefined)).status,403);
  assert.equal((await retire('human-key','human-key')).status,403);
  delete process.env.CLAWTASK_APPROVAL_TOKEN;
  assert.equal((await retire('human-key',operatorSecret)).status,503);
  process.env.CLAWTASK_APPROVAL_TOKEN = operatorSecret;
  assert.equal(calls.length,0);
  assert.equal((await (await retire('human-key',operatorSecret)).json()).data.result,'reconciled');
  assert.equal((await retire('human-key',undefined)).status,403);
  assert.equal((await (await retire('human-key',operatorSecret)).json()).data.result,'already_reconciled');
  assert.deepEqual(calls,[{...body,taskId:'task',actorId:'human'},{...body,taskId:'task',actorId:'human'}]);
});

const decide = (requestId: string, body: unknown, token: string | null = 'human-key', id = 'TEST-001', approvalToken: string | null = operatorSecret) => {
  const req = request('POST', token ?? undefined, body);
  if (approvalToken) req.headers.set('x-clawtask-approval-token', approvalToken);
  return decideRoute(req, { params: Promise.resolve({ id, requestId }) });
};
const proposedId = async () => (await (await post()).json()).data.id as string;
const queueSnapshot = () => ['tasks', 'task_dispatches', 'task_sessions', 'comments', 'activity'].map(table =>
  db.prepare('SELECT * FROM ' + table).all());

test('human approval records one durable receipt; no queue, task, or session effects', async () => {
  const id = await proposedId();
  const original = queueSnapshot();
  const results = await Promise.all([decide(id, { decision: 'approved' }), decide(id, { decision: 'approved' })]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 201]);
  const [first, second] = await Promise.all(results.map(r => r.json()));
  assert.deepEqual(first, second);
  assert.equal(first.data.requestId, id);
  assert.equal(first.data.actorId, 'human');
  assert.equal(first.data.decision, 'approved');
  assert.ok(first.data.createdAt);
  assert.equal((await decide(id, { decision: 'rejected' })).status, 409);
  db.close();
  db = new Database(databaseFile);
  globalThis.__clawtask_db = db;
  const list = await GET(request('GET', 'human-key'), props());
  assert.deepEqual((await list.json()).data[0].decision, first.data);
  assert.deepEqual(queueSnapshot(), original);
});

test('a rejected request cannot later be approved, even after the run closes', async () => {
  const id = await proposedId();
  db.exec("UPDATE task_dispatches SET state='outcome_required'");
  const first = await decide(id, { decision: 'rejected' });
  assert.equal(first.status, 201);
  assert.equal((await first.json()).data.decision, 'rejected');
  db.exec("UPDATE tasks SET status='done' WHERE id='task'");
  assert.equal((await decide(id, { decision: 'rejected' })).status, 200);
  assert.equal((await decide(id, { decision: 'approved' })).status, 409);
});

test('the real blocked transition removes assignment and prevents a first decision', async () => {
  const id = await proposedId();
  const response = await statusRoute(request('POST', 'human-key', { status: 'blocked' }), props());
  assert.equal(response.status, 200);
  const { data } = await response.json();
  assert.equal(data.status, 'blocked');
  assert.equal(data.assigneeId, null);
  assert.equal(data.assigneeType, null);
  assert.equal((await (await get('human-key')).json()).data[0].decisionAvailable, false);
  assert.equal((await decide(id, { decision: 'approved' })).status, 409);
});

test('a reopened task can accept its exact decision while archive cleanup is pending', async () => {
  const id = await proposedId();
  db.exec("UPDATE tasks SET status='done' WHERE id='task'; UPDATE task_sessions SET cleanupPending=1");
  const response = await statusRoute(request('POST', 'human-key', { status: 'in_progress' }), props());
  assert.equal(response.status, 200);
  assert.equal(db.prepare('SELECT cleanupPending FROM task_sessions').pluck().get(), 1);
  assert.equal((await (await get('human-key')).json()).data[0].decisionAvailable, true);
  assert.equal((await decide(id, { decision: 'approved' })).status, 201);
});

test('an approval secret matching an agent or external key disables POST and the UI affordance', async () => {
  const id = await proposedId();
  const body = { decision: 'approved' };
  for (const table of ['agents', 'external_systems']) {
    db.prepare(`UPDATE ${table} SET apiKeyHash=? WHERE id=?`).run(tokenHash(operatorSecret), table === 'agents' ? 'owner' : 'external');
    assert.equal((await decide(id, body)).status, 503, table);
    assert.equal((await (await get('human-key')).json()).data[0].decisionAvailable, false, table);
    db.prepare(`UPDATE ${table} SET apiKeyHash=? WHERE id=?`).run(tokenHash('restored-test-key'), table === 'agents' ? 'owner' : 'external');
    assert.equal((await (await get('human-key')).json()).data[0].decisionAvailable, true, table);
  }
  assert.equal((await decide(id, body)).status, 201);
});

test('decision auth, request identity and strict input', async () => {
  const id = await proposedId();
  const body = { decision: 'approved' };
  assert.equal((await decide(id, body, null)).status, 401);
  for (const token of ['owner-key', 'other-key', 'external-key']) assert.equal((await decide(id, body, token)).status, 403);
  for (const bad of [null, {}, { decision: 'yes' }, { ...body, actorId: 'human' }, { ...body, commit: '2'.repeat(40) }]) {
    assert.equal((await decide(id, bad)).status, 400);
  }
  assert.equal((await decide(id, body, 'human-key', 'TEST-002')).status, 404);
  assert.equal((await decide('absent', body)).status, 404);
});

test('undecided requests fail closed if local bindings drift or a newer dispatch exists', async () => {
  const id = await proposedId();
  const body = { decision: 'approved' };
  for (const [change, restore] of [
    ["UPDATE task_sessions SET sessionId='replacement'", "UPDATE task_sessions SET sessionId='session-1'"],
    ["UPDATE task_sessions SET creationPending=1", "UPDATE task_sessions SET creationPending=0"],
    ["UPDATE task_dispatches SET runtimeSessionRevision='revision-2'", "UPDATE task_dispatches SET runtimeSessionRevision='revision-1'"],
    ["UPDATE task_dispatches SET runId='wrong'", "UPDATE task_dispatches SET runId='run-1'"],
    ["UPDATE tasks SET assigneeId='other' WHERE id='task'", "UPDATE tasks SET assigneeId='owner' WHERE id='task'"],
    ["UPDATE tasks SET status='done' WHERE id='task'", "UPDATE tasks SET status='in_progress' WHERE id='task'"],
  ]) {
    db.exec(change);
    assert.equal((await decide(id, body)).status, 409, change);
    db.exec(restore);
  }
  db.exec("INSERT INTO task_dispatches(id,taskId,agentId,sessionKey,state) VALUES ('new','task','owner','agent:one:clawtask:task','pending')");
  assert.equal((await decide(id, body)).status, 409);
  const listed = await GET(request('GET', 'human-key'), props());
  assert.equal((await listed.json()).data[0].decision, undefined);
});

test('a plain approval-like comment does not decide an immutable request', async () => {
  const id = await proposedId();
  db.prepare("INSERT INTO comments(id,taskId,authorId,authorType,content) VALUES ('comment','task','human','human',?)").run('Approved ' + id);
  const listed = await GET(request('GET', 'human-key'), props());
  assert.equal((await listed.json()).data[0].decision, undefined);
  assert.equal((await decide(id, { decision: 'rejected' })).status, 201);
});

test('the UI bootstrap credential alone cannot decide; missing or unsafe operator configuration fails closed', async () => {
  const id = await proposedId();
  const { GET: bootstrap } = await import('../src/app/api/v1/auth/token/route');
  const boot = await (await bootstrap()).json();
  assert.equal(boot.data.token, 'human-key');
  assert.doesNotMatch(JSON.stringify(boot), new RegExp(operatorSecret));
  const body = { decision: 'approved' };
  assert.equal((await decide(id, body, boot.data.token, 'TEST-001', null)).status, 403);
  assert.equal((await decide(id, body, boot.data.token, 'TEST-001', boot.data.token)).status, 403);
  delete process.env.CLAWTASK_APPROVAL_TOKEN;
  assert.equal((await decide(id, body)).status, 503);
  assert.equal((await (await get('human-key')).json()).data[0].decisionAvailable, false);
  process.env.CLAWTASK_APPROVAL_TOKEN = 'shared-human-token-that-is-long-enough';
  process.env.CLAWTASK_UI_TOKEN = process.env.CLAWTASK_APPROVAL_TOKEN;
  assert.equal((await decide(id, body, process.env.CLAWTASK_UI_TOKEN, 'TEST-001', process.env.CLAWTASK_APPROVAL_TOKEN)).status, 503);
  const listed = await GET(request('GET', process.env.CLAWTASK_UI_TOKEN), props());
  assert.equal((await listed.json()).data[0].decision, undefined);
});
