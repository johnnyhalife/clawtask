import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { insertActivity, publishActivity } from './activity';
import { configuredApprovalToken } from './approval-token';

interface Checkpoint {
  kind: 'git';
  ref: string;
  commit: string;
}

interface Proposal {
  dispatchId: string;
  runId: string;
  action: string;
  scope: string;
  checkpoint: Checkpoint;
}

interface Binding {
  sessionKey: string;
  sessionId: string;
  sessionRevision: string;
}

interface StoredRequest extends Omit<Proposal, 'checkpoint'>, Binding {
  id: string;
  taskId: string;
  agentId: string;
  checkpointRef: string;
  checkpointCommit: string;
  createdAt: string;
}

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function bounded(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= limit && value === value.trim() && !/[\x00-\x1f\x7f]/.test(value);
}

function gitRef(ref: unknown): ref is string {
  return typeof ref === 'string' && ref.length <= 256 && /^refs\/(heads|tags)\/[a-zA-Z0-9._/-]+$/.test(ref)
    && !ref.endsWith('.') && !ref.includes('..')
    && ref.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock'));
}

export function parseApprovalProposal(value: unknown): Proposal | null {
  const input = object(value);
  if (!input || Object.keys(input).some(key => !['dispatchId', 'runId', 'action', 'scope', 'checkpoint'].includes(key))) return null;
  const { dispatchId, runId, action, scope } = input;
  const checkpoint = object(input.checkpoint);
  if (!bounded(dispatchId, 128) || !bounded(runId, 128) || !bounded(action, 256) || !bounded(scope, 2048)
    || !checkpoint || Object.keys(checkpoint).length !== 3 || checkpoint.kind !== 'git' || !gitRef(checkpoint.ref)
    || typeof checkpoint.commit !== 'string' || !/^([a-f0-9]{40}|[a-f0-9]{64})$/.test(checkpoint.commit)) return null;
  return { dispatchId, runId, action, scope, checkpoint: { kind: 'git', ref: checkpoint.ref, commit: checkpoint.commit } };
}

function view({ checkpointRef, checkpointCommit, ...request }: StoredRequest) {
  return { ...request, state: 'proposed' as const, checkpoint: { kind: 'git', ref: checkpointRef, commit: checkpointCommit } };
}

type Result = { kind: 'created' | 'existing'; request: ReturnType<typeof view> }
  | { kind: 'forbidden' | 'conflict' };

export function recordApprovalProposal(db: Database.Database, taskId: string, agentId: string, proposal: Proposal): Result {
  const { activityId, ...result } = db.transaction((): Result & { activityId?: string } => {
    const task = db.prepare('SELECT status,assigneeId,assigneeType FROM tasks WHERE id=?').get(taskId) as
      { status: string; assigneeId: string | null; assigneeType: string | null } | undefined;
    if (task?.assigneeId !== agentId || task.assigneeType !== 'agent') return { kind: 'forbidden' };

    const existing = db.prepare('SELECT * FROM task_approval_requests WHERE dispatchId=? AND taskId=? AND agentId=?')
      .get(proposal.dispatchId, taskId, agentId) as StoredRequest | undefined;
    if (existing) {
      const same = existing.runId === proposal.runId && existing.action === proposal.action && existing.scope === proposal.scope
        && existing.checkpointRef === proposal.checkpoint.ref && existing.checkpointCommit === proposal.checkpoint.commit;
      return same ? { kind: 'existing', request: view(existing) } : { kind: 'conflict' };
    }
    if (!['todo', 'in_progress'].includes(task.status)) return { kind: 'conflict' };

    // Bind to ClawTask's saved session, never to identity supplied by the caller.
    // This is a proposal only, not proof of the Gateway's current state or run end.
    // cleanupPending is archive bookkeeping and can survive reopening an unarchived session.
    const binding = db.prepare(
      'SELECT d.sessionKey, s.sessionId, d.runtimeSessionRevision AS sessionRevision '
      + 'FROM task_dispatches d JOIN task_sessions s '
      + 'ON s.taskId=d.taskId AND s.agentId=d.agentId AND s.sessionKey=d.sessionKey '
      + "WHERE d.id=? AND d.runId=? AND d.taskId=? AND d.agentId=? AND d.state='running' "
      + 'AND s.creationPending=0',
    ).get(proposal.dispatchId, proposal.runId, taskId, agentId) as Binding | undefined;
    if (!binding?.sessionId?.trim() || !binding.sessionRevision?.trim()) return { kind: 'conflict' };

    const stored = db.prepare(
      'INSERT INTO task_approval_requests '
      + '(id, taskId, agentId, dispatchId, runId, sessionKey, sessionId, sessionRevision, action, scope, checkpointRef, checkpointCommit) '
      + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *',
    ).get(randomUUID(), taskId, agentId, proposal.dispatchId, proposal.runId, binding.sessionKey, binding.sessionId,
      binding.sessionRevision, proposal.action, proposal.scope, proposal.checkpoint.ref, proposal.checkpoint.commit) as StoredRequest;
    const activityId = insertActivity(db, {
      taskId, actorId: agentId, actorType: 'agent', verb: 'approval_proposed', meta: { requestId: stored.id },
    });
    return { kind: 'created', request: view(stored), activityId };
  }).immediate();
  if (activityId) publishActivity(db, activityId);
  return result;
}

export type ApprovalChoice = 'approved' | 'rejected';
export interface ApprovalDecision {
  requestId: string;
  actorId: string;
  decision: ApprovalChoice;
  createdAt: string;
}

export function parseApprovalDecision(value: unknown): ApprovalChoice | null {
  const input = object(value);
  if (!input || Object.keys(input).length !== 1) return null;
  return input.decision === 'approved' || input.decision === 'rejected' ? input.decision : null;
}

// An exact match against the local ledger is necessary, but does not prove that
// the Gateway session or the proposed Git commit still exists.
const eligibility = `EXISTS (
  SELECT 1 FROM tasks t JOIN task_dispatches d ON d.taskId=t.id
  JOIN task_sessions s ON s.taskId=t.id
  WHERE t.id=r.taskId AND t.assigneeType='agent' AND t.assigneeId=r.agentId
    AND t.status IN ('todo', 'in_progress')
    AND d.id=r.dispatchId AND d.agentId=r.agentId AND d.runId=r.runId
    AND d.sessionKey=r.sessionKey AND d.runtimeSessionRevision=r.sessionRevision
    AND d.state IN ('running','recovery','completed','outcome_required')
    AND s.agentId=r.agentId AND s.sessionKey=r.sessionKey AND s.sessionId=r.sessionId
    AND s.creationPending=0
    AND NOT EXISTS (SELECT 1 FROM task_dispatches later WHERE later.taskId=t.id AND later.seq>d.seq)
)`;

type DecisionResult = { kind: 'created' | 'existing'; receipt: ApprovalDecision }
  | { kind: 'not_found' | 'conflict' };

export function recordApprovalDecision(
  db: Database.Database, taskId: string, requestId: string, actorId: string, decision: ApprovalChoice,
): DecisionResult {
  return db.transaction((): DecisionResult => {
    const binding = db.prepare(`SELECT ${eligibility} AS eligible
      FROM task_approval_requests r WHERE r.taskId=? AND r.id=?`).get(taskId, requestId) as { eligible: number } | undefined;
    if (!binding) return { kind: 'not_found' };
    const existing = db.prepare('SELECT * FROM task_approval_decisions WHERE requestId=?').get(requestId) as ApprovalDecision | undefined;
    if (existing) {
      return existing.actorId === actorId && existing.decision === decision
        ? { kind: 'existing', receipt: existing } : { kind: 'conflict' };
    }
    if (!binding.eligible) return { kind: 'conflict' };
    const receipt = db.prepare('INSERT INTO task_approval_decisions(requestId, actorId, decision) VALUES (?, ?, ?) RETURNING *')
      .get(requestId, actorId, decision) as ApprovalDecision;
    return { kind: 'created', receipt };
  }).immediate();
}

type ListedRequest = StoredRequest & {
  eligible: number;
  decisionChoice: ApprovalChoice | null;
  decisionActorId: string | null;
  decidedAt: string | null;
};

export function listApprovalProposals(db: Database.Database, taskId: string, agentId?: string) {
  const sql = `SELECT r.*, ${eligibility} AS eligible,
    a.decision AS decisionChoice, a.actorId AS decisionActorId, a.createdAt AS decidedAt
    FROM task_approval_requests r LEFT JOIN task_approval_decisions a ON a.requestId=r.id
    WHERE r.taskId=?${agentId === undefined ? '' : ' AND r.agentId=?'} ORDER BY r.createdAt, r.id`;
  const params = agentId === undefined ? [taskId] : [taskId, agentId];
  const rows = db.prepare(sql).all(...params) as ListedRequest[];
  const configured = rows.some(row => row.eligible && !row.decisionChoice) && Boolean(configuredApprovalToken(db));
  return rows.map(({ eligible, decisionChoice, decisionActorId, decidedAt, ...row }) => ({
    ...view(row),
    decisionAvailable: Boolean(configured && eligible && !decisionChoice),
    ...(decisionChoice && decisionActorId && decidedAt
      ? { decision: { requestId: row.id, actorId: decisionActorId, decision: decisionChoice, createdAt: decidedAt } }
      : {}),
  }));
}
