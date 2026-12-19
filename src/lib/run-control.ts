import Database from 'better-sqlite3';
import { v4 as uuidv4 } from 'uuid';
import { admitAssignment, Dispatch, RETIRED_FOR_SUCCESSOR, RETIRED_WITHOUT_RETRY } from './run-store';
import { validateTaskRuntime, type TaskRuntime } from './task-runtime';
import type { CreationHandoff } from './runtime-control';
import { sessionHasActiveRun } from './session-activity';
type RuntimePreparation = (conn: any, row: Dispatch, session: any, settings: TaskRuntime, creation: CreationHandoff) => Promise<any>;
class RuntimePreparationFailed extends Error {}

interface Transport {
  agentId: string; openclawAgentId: string;
  currentTaskId: string | null; currentRunId: string | null;
  gatewayVersion?: string;
  generation?: number;
}
type Request = (conn: any, method: string, params: any, timeout?: number) => Promise<any>;
export type ConnectionLookup<T extends Transport = Transport> = (agentId: string) => T | undefined;
function explicitlyIdle(session: any) {
  return Array.isArray(session?.activeRunIds) && session.activeRunIds.length===0 && !sessionHasActiveRun(session);
}
const OWNED = "state IN ('submitting','running','recovery')";
const APPROVAL_COMMENT = "c.authorType='human' AND c.type='message' AND lower(trim(c.content))='approved'";
const ARCHIVE_FENCE_GATEWAY = '2026.12.5';
export interface DispatchRecoveryInput {
  taskId: string;
  dispatchId: string;
  actorId: string;
  evidence: { runId: string; endedAt: string; event: string };
}
export interface DispatchRetirementInput {
  taskId: string; actorId: string; dispatchId: string; runId: string;
  expectedLifecycleRevision: string; cancelPendingDispatchIds: string[];
}
export interface ApprovalRecoveryInput {
  taskId: string;
  actorId: string;
  dispatchId: string;
  runId: string;
  approvalCommentId: string;
  skipCommentIds: string[];
  successorTaskId?: string;
}
type RecoveryRow = Dispatch & { seq: number; errorCode: string | null; createdAt: string };

type WaitObservation = { status: 'ok' | 'error'; startedAt: number | null; endedAt: number };
function timestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function classifyWaitResult(result: any, runId: string | null): WaitObservation | 'restart' | null {
  if (!runId || result?.runId !== runId) return null;
  // The Gateway may still resume a run interrupted by its own restart.
  if (result.stopReason === 'restart') return 'restart';
  if ((result.status !== 'ok' && result.status !== 'error')
    || (result.yielded !== undefined && result.yielded !== false)
    || (result.pendingError !== undefined && result.pendingError !== false)
    || !timestamp(result.endedAt)) return null;
  const startedAt = result.startedAt ?? null;
  if (startedAt !== null && (!timestamp(startedAt) || startedAt > result.endedAt)) return null;
  return { status: result.status, startedAt, endedAt: result.endedAt };
}

/** One local owner per agent, one serialized lifecycle operation per task. */
export class RunControl {
  private pumps = new Set<string>();
  private repump = new Set<string>();
  private locks = new Map<string, Promise<unknown>>();
  constructor(private db: Database.Database, private request: Request,
    private available: (conn: any) => boolean, private message: (task: any, comment: any, conn: any) => string,
    private reopened: (taskId: string) => void = () => {},
    private runtime: RuntimePreparation = async () => { throw new Error('runtime_transport_unavailable'); }) {}

  private log(event: string, row: {taskId: string; runId?: string | null}, code?: string) {
    console.info('[adapter]', JSON.stringify({event,taskId:row.taskId,runId:row.runId ?? undefined,code}));
  }
  private async serialized<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(id) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(operation);
    this.locks.set(id,current);
    try { return await current; } finally { if (this.locks.get(id)===current) this.locks.delete(id); }
  }
  private owner(agentId: string) {
    return this.db.prepare('SELECT * FROM task_dispatches WHERE agentId=? AND '+OWNED).get(agentId) as Dispatch | undefined;
  }
  private session(taskId: string) { return this.db.prepare('SELECT * FROM task_sessions WHERE taskId=?').get(taskId) as any; }
  private remember(row: Dispatch) {
    const previous = this.session(row.taskId);
    if (previous && (previous.sessionKey!==row.sessionKey || previous.agentId!==row.agentId)) throw new Error('session_owner_changed');
    this.db.prepare('INSERT OR IGNORE INTO task_sessions(taskId,agentId,sessionKey) VALUES(?,?,?)').run(row.taskId,row.agentId,row.sessionKey);
  }
  private async describe(conn: Transport, row: any, requireExisting: boolean, allowIdentityBinding = false) {
    if (this.session(row.taskId)?.creationPending) throw new RuntimePreparationFailed();
    // `key` is sufficient to identify the session on current Gateways. Older
    // Gateways may require the redundant agent id, so retry only when the
    // portable request is rejected.
    let result: any;
    try {
      result = await this.request(conn,'sessions.describe',{key:row.sessionKey});
    } catch {
      result = await this.request(conn,'sessions.describe',{key:row.sessionKey,agentId:conn.openclawAgentId});
    }
    if (!result || !('session' in result)) throw new Error('invalid_describe');
    const session=result.session;
    if (session===null && !requireExisting) return null;
    if (!session || typeof session.sessionId!=='string' || typeof session.archived!=='boolean') throw new Error('missing_session_or_contract');
    const hasActiveRun = sessionHasActiveRun(session);
    const stored=this.session(row.taskId);
    if (!stored?.sessionId && !allowIdentityBinding && this.db.prepare("SELECT 1 FROM task_dispatches WHERE taskId=? AND state!='pending' LIMIT 1").get(row.taskId)) throw new Error('original_identity_unobserved');
    if (stored?.sessionId && stored.sessionId!==session.sessionId) throw new Error('session_identity_changed');
    this.db.prepare('UPDATE task_sessions SET sessionId=? WHERE taskId=? AND (sessionId IS NULL OR sessionId=?)').run(session.sessionId,row.taskId,session.sessionId);
    return {...session,hasActiveRun};
  }
  private pending(taskId: string) {
    return !!this.db.prepare("SELECT 1 FROM task_dispatches WHERE taskId=? AND state IN ('pending','submitting','running','recovery') LIMIT 1").get(taskId);
  }

  private recoveryRow(taskId: string, dispatchId: string, runId: string) {
    return this.db.prepare('SELECT * FROM task_dispatches WHERE id=? AND taskId=? AND runId=?')
      .get(dispatchId,taskId,runId) as RecoveryRow | undefined;
  }

  private recoveryAudit(taskId: string, actorId: string, dispatchId: string, verb: string) {
    const meta = this.db.prepare("SELECT meta FROM activity WHERE taskId=? AND actorId=? AND actorType='human' AND humanRequested=1 AND verb=? AND json_extract(meta,'$.dispatchId')=?")
      .pluck().get(taskId,actorId,verb,dispatchId) as string | undefined;
    return meta ? JSON.parse(meta) : undefined;
  }

  private matchingMemory(conn: Transport, taskId: string, runId: string) {
    return (conn.currentTaskId===null && conn.currentRunId===null) || (conn.currentTaskId===taskId && conn.currentRunId===runId);
  }

  /** Human-attested run-end plus a fresh read of the original archived session. */
  async reconcileExhaustedRun(findConnection: ConnectionLookup, input: DispatchRecoveryInput) {
    const {taskId, dispatchId, actorId, evidence} = input;
    const {runId, endedAt, event} = evidence;
    const ended = Date.parse(endedAt);
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(runId) || event!=='run '+runId+' ended with stopReason=stop' ||
        !Number.isFinite(ended) || new Date(ended).toISOString()!==endedAt || ended>Date.now()) return 'invalid_evidence';

    return this.serialized(taskId,async()=>{
      const inspect = () => this.recoveryRow(taskId,dispatchId,runId);
      const row = inspect();
      if (!row) return 'conflict';
      if (!Number.isFinite(Date.parse(row.createdAt)) || ended<Date.parse(row.createdAt)) return 'invalid_evidence';
      if (row.state==='completed' && row.errorCode==='operator_reconciled') {
        const audit = this.recoveryAudit(taskId,actorId,dispatchId,'dispatch_reconciled');
        const proof = audit?.evidence;
        return audit?.agentId===row.agentId && proof?.source==='operator_attested_gateway_journal' &&
          proof.runId===runId && proof.endedAt===endedAt && proof.event===event ? 'already_reconciled' : 'conflict';
      }
      const permits = (candidate: RecoveryRow | undefined) => candidate?.agentId===row.agentId &&
        candidate.state==='recovery' && candidate.errorCode==='recovery_required' && candidate.attempts>=6 &&
        !!this.db.prepare("SELECT 1 FROM tasks WHERE id=? AND status='done' AND assigneeType='agent' AND assigneeId=?").get(taskId,row.agentId) &&
        !this.db.prepare("SELECT 1 FROM task_dispatches WHERE taskId=? AND id<>? AND state!='completed'").get(taskId,dispatchId);
      if (!permits(row)) return 'conflict';
      const conn = findConnection(row.agentId);
      if (!conn || !this.available(conn)) return 'agent_unavailable';
      if (!this.matchingMemory(conn,taskId,runId)) return 'conflict';
      const generation = conn.generation;
      const stored = this.session(taskId);
      if (!stored?.sessionId || stored.creationPending || stored.sessionKey!==row.sessionKey || stored.agentId!==row.agentId) return 'session_unverified';
      try {
        const result = await this.request(conn,'sessions.describe',{key:row.sessionKey},10000);
        const observed = result?.session;
        if (observed?.key!==row.sessionKey || observed.sessionId!==stored.sessionId || observed.archived!==true ||
            !explicitlyIdle(observed)) return 'session_unverified';
      } catch { return 'session_unverified'; }

      const reconciled = this.db.transaction(()=>{
        const fresh = inspect();
        const binding = this.session(taskId);
        if (!permits(fresh) || fresh?.sessionKey!==row.sessionKey || !this.matchingMemory(conn,taskId,runId) ||
            !this.available(conn) || conn.generation!==generation ||
            binding?.sessionKey!==row.sessionKey || binding?.sessionId!==stored.sessionId || binding?.agentId!==row.agentId || binding?.creationPending!==0) return false;
        const changed = this.db.prepare("UPDATE task_dispatches SET state='completed',errorCode='operator_reconciled' WHERE id=? AND taskId=? AND agentId=? AND runId=? AND state='recovery' AND errorCode='recovery_required'")
          .run(dispatchId,taskId,conn.agentId,runId).changes;
        if (changed!==1) return false;
        // No broadcast before the transaction commits. The audit and release are inseparable.
        this.db.prepare("INSERT INTO activity(id,taskId,actorId,actorType,verb,humanRequested,meta) VALUES(?,?,?,'human','dispatch_reconciled',1,?)")
          .run(uuidv4(),taskId,actorId,JSON.stringify({dispatchId,agentId:conn.agentId,sessionId:stored.sessionId,
            evidence:{source:'operator_attested_gateway_journal',runId,endedAt,event}}));
        return true;
      }).immediate();
      if (!reconciled) return 'conflict';
      if (conn.currentTaskId===taskId && conn.currentRunId===runId) {
        conn.currentTaskId=null;conn.currentRunId=null;
      }
      this.log('operator_reconciled',row);
      return 'reconciled';
    });
  }

  /** Release an exhausted owner on exact completion or irreversible retirement for a separate task. */
  async resumeApproved(findConnection: ConnectionLookup, input: ApprovalRecoveryInput) {
    const {taskId,actorId,dispatchId,runId,approvalCommentId,skipCommentIds,successorTaskId} = input;
    const retiredCode = successorTaskId ? RETIRED_FOR_SUCCESSOR : 'operator_retired_for_approval';
    const sameSkips = (ids: string[]) => Array.isArray(ids) && ids.length===skipCommentIds.length &&
      new Set(ids).size===ids.length && ids.every(id=>skipCommentIds.includes(id));
    return this.serialized(taskId,async()=>{
      const inspect = () => this.recoveryRow(taskId,dispatchId,runId);
      const row = inspect();
      if (!row) return 'conflict';
      if (row.state==='completed' && row.errorCode===retiredCode) {
        const audit = this.recoveryAudit(taskId,actorId,dispatchId,'dispatch_approval_resumed');
        return audit?.agentId===row.agentId && audit.runId===runId && audit.approvalCommentId===approvalCommentId &&
          audit.successorTaskId===successorTaskId && sameSkips(audit.skipCommentIds) ? 'already_reconciled' : 'conflict';
      }
      const stagedSuccessor = () => successorTaskId && this.db.prepare(
        "SELECT 1 FROM tasks s JOIN tasks t ON t.id=? AND s.projectId IS t.projectId WHERE s.id=? AND s.id<>t.id"+
        " AND s.status='todo' AND s.assigneeId IS NULL AND s.assigneeType IS NULL"+
        " AND NOT EXISTS(SELECT 1 FROM task_dispatches WHERE taskId=s.id) AND NOT EXISTS(SELECT 1 FROM task_sessions WHERE taskId=s.id)"
      ).get(taskId,successorTaskId);
      const queued = (owner: RecoveryRow | undefined) => {
        if (owner?.agentId!==row.agentId || owner.state!=='recovery' || owner.errorCode!=='recovery_required' || owner.attempts<6 ||
            !this.db.prepare("SELECT 1 FROM tasks WHERE id=? AND status='in_progress' AND assigneeType='agent' AND assigneeId=?").get(taskId,row.agentId)) return;
        const entries = this.db.prepare(
          'SELECT d.*, c.authorType, c.type AS commentType, c.taskId AS commentTaskId, CASE WHEN '+APPROVAL_COMMENT+
          " AND c.authorId=? THEN 1 ELSE 0 END AS approved FROM task_dispatches d LEFT JOIN comments c ON c.id=d.commentId"+
          " WHERE d.taskId=? AND d.id<>? AND d.state!='completed' ORDER BY d.seq"
        ).all(actorId,taskId,dispatchId) as Array<RecoveryRow & {authorType: string; commentType: string; commentTaskId: string; approved: number}>;
        // The sole continuation must follow every explicitly skipped, never-submitted comment.
        if (entries.some(d=>d.state!=='pending' || d.runId!==null || d.attempts!==0 || d.agentId!==row.agentId ||
            d.sessionKey!==owner.sessionKey || d.seq<=owner.seq || d.authorType!=='human' || d.commentType!=='message' || d.commentTaskId!==taskId)) return;
        const approval = entries.at(-1);
        const skips = entries.slice(0,-1);
        if (approval?.commentId!==approvalCommentId || approval.approved!==1 || !sameSkips(skips.map(d=>d.commentId!))) return;
        return {approval,skips};
      };
      if (!queued(row) || (successorTaskId && !stagedSuccessor())) return 'conflict';
      const conn = findConnection(row.agentId);
      if (!conn || !this.available(conn)) return 'agent_unavailable';
      if (!this.matchingMemory(conn,taskId,runId)) return 'conflict';
      const generation = conn.generation;
      const stored = this.session(taskId);
      const matchesBinding = (binding: any) => binding?.sessionId && binding.sessionId===stored?.sessionId &&
        binding.sessionKey===row.sessionKey && binding.agentId===row.agentId && binding.creationPending===0;
      if (!matchesBinding(stored)) return 'session_unverified';
      const validTime = (value: number) => Number.isSafeInteger(value) && value>=Date.parse(row.createdAt) && value<=Date.now();
      let endedAt: number | undefined;
      let archiveEvidence: {archivedAt: number; lifecycleRevision: string; gatewayVersion: string} | undefined;
      if (successorTaskId) {
        if (conn.gatewayVersion!==ARCHIVE_FENCE_GATEWAY) return 'session_unverified';
      } else {
        try {
          const receipt = await this.request(conn,'agent.wait',{runId,timeoutMs:2000},5000);
          if (receipt?.runId!==runId || receipt.status!=='ok' || (receipt.yielded!==undefined && receipt.yielded!==false) ||
              !validTime(receipt.endedAt)) return 'run_unverified';
          endedAt = receipt.endedAt;
        } catch { return 'run_unverified'; }
      }
      try {
        const {session} = await this.request(conn,'sessions.describe',{key:row.sessionKey},10000);
        if (session?.key!==row.sessionKey || session.sessionId!==stored.sessionId || session.archived!==!!successorTaskId ||
            !explicitlyIdle(session)) return 'session_unverified';
        if (successorTaskId) {
          if (session.archiveReason!=='manual' || !validTime(session.archivedAt) || typeof session.lifecycleRevision!=='string' ||
              !session.lifecycleRevision.trim()) return 'session_unverified';
          archiveEvidence = {archivedAt:session.archivedAt,lifecycleRevision:session.lifecycleRevision,gatewayVersion:ARCHIVE_FENCE_GATEWAY};
        }
      } catch { return 'session_unverified'; }

      const committed = this.db.transaction(()=>{
        const fresh = inspect();
        const queue = queued(fresh);
        if (!queue || fresh?.sessionKey!==row.sessionKey || !matchesBinding(this.session(taskId)) || !this.matchingMemory(conn,taskId,runId) ||
            !this.available(conn) || conn.generation!==generation ||
            (successorTaskId && (!stagedSuccessor() || conn.gatewayVersion!==ARCHIVE_FENCE_GATEWAY))) return false;
        const changed = this.db.prepare("UPDATE task_dispatches SET state='completed',errorCode=? WHERE id=? AND runId=? AND state='recovery' AND errorCode='recovery_required'")
          .run(retiredCode,dispatchId,runId).changes;
        if (changed!==1) return false;
        const skip = this.db.prepare("UPDATE task_dispatches SET state='completed',errorCode='operator_skipped_for_approval' WHERE id=? AND state='pending'");
        for (const item of queue.skips) {
          if (skip.run(item.id).changes!==1) throw new Error('approval_skip_conflict');
        }
        let successorDispatchId: unknown;
        if (successorTaskId) {
          // Keep the archive fence in place; the old task cannot be assigned or restored by Clawtask.
          this.db.prepare("UPDATE task_dispatches SET state='completed',errorCode='operator_approval_handed_off' WHERE id=? AND state='pending'").run(queue.approval.id);
          this.db.prepare("UPDATE tasks SET status='archived',assigneeId=NULL,assigneeType=NULL,updatedAt=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?").run(taskId);
          this.db.prepare('UPDATE task_sessions SET cleanupPending=0 WHERE taskId=?').run(taskId);
          this.db.prepare("UPDATE tasks SET assigneeId=?,assigneeType='agent',updatedAt=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?").run(row.agentId,successorTaskId);
          admitAssignment(this.db,this.db.prepare('SELECT * FROM tasks WHERE id=?').get(successorTaskId));
          successorDispatchId = this.db.prepare("SELECT id FROM task_dispatches WHERE taskId=? AND agentId=? AND state='pending'").pluck().get(successorTaskId,row.agentId);
          if (!successorDispatchId) throw new Error('successor_admission_conflict');
          this.db.prepare("INSERT INTO activity(id,taskId,actorId,actorType,verb,humanRequested,meta) VALUES(?,?,?,'human','assigned',1,?)")
            .run(uuidv4(),successorTaskId,actorId,JSON.stringify({assigneeId:row.agentId,assigneeType:'agent',sourceTaskId:taskId,approvalCommentId}));
        } else {
          const marked = this.db.prepare("UPDATE task_dispatches SET operatorApproved=1,errorCode=NULL WHERE id=? AND state='pending'").run(queue.approval.id).changes;
          if (marked!==1) throw new Error('approval_dispatch_conflict');
        }
        this.db.prepare("INSERT INTO activity(id,taskId,actorId,actorType,verb,humanRequested,meta) VALUES(?,?,?,'human','dispatch_approval_resumed',1,?)")
          .run(uuidv4(),taskId,actorId,JSON.stringify({dispatchId,runId,endedAt,archiveEvidence,successorTaskId,successorDispatchId,
            source:successorTaskId?'gateway_archive_fence':'gateway_agent_wait',
            agentId:row.agentId,sessionId:stored.sessionId,approvalCommentId,approvalDispatchId:queue.approval.id,
            skipCommentIds:queue.skips.map(d=>d.commentId),skipDispatchIds:queue.skips.map(d=>d.id)}));
        return true;
      }).immediate();
      if (!committed) return 'conflict';
      if (conn.currentTaskId===taskId && conn.currentRunId===runId) {
        conn.currentTaskId=null;conn.currentRunId=null;
      }
      this.log(retiredCode,row);
      return 'reconciled';
    });
  }

  /** Retire an exhausted detached task only after the original Gateway session is manually fenced. */
  async retireDispatch(findConnection: ConnectionLookup, input: DispatchRetirementInput) {
    const {taskId,actorId,dispatchId,runId,expectedLifecycleRevision,cancelPendingDispatchIds} = input;
    const exactSet = (ids: string[]) => ids.length===cancelPendingDispatchIds.length &&
      new Set(cancelPendingDispatchIds).size===ids.length && ids.every(id=>cancelPendingDispatchIds.includes(id));
    return this.serialized(taskId,async()=>{
      const inspect = () => this.recoveryRow(taskId,dispatchId,runId);
      const row = inspect();
      if (!row) return 'conflict';
      if (row.state==='completed' && row.errorCode===RETIRED_WITHOUT_RETRY) {
        const audit = this.recoveryAudit(taskId,actorId,dispatchId,'dispatch_retired');
        return audit?.runId===runId && audit.agentId===row.agentId && audit.lifecycleRevision===expectedLifecycleRevision &&
          Array.isArray(audit.cancelPendingDispatchIds) && exactSet(audit.cancelPendingDispatchIds) ? 'already_reconciled' : 'conflict';
      }
      const candidates = (candidate: RecoveryRow | undefined) => {
        if (!candidate || candidate.state!=='recovery' || candidate.errorCode!=='recovery_required' || candidate.attempts<6 ||
            candidate.agentId!==row.agentId || candidate.sessionKey!==row.sessionKey || this.owner(row.agentId)?.id!==dispatchId ||
            !this.db.prepare("SELECT 1 FROM tasks WHERE id=? AND status='todo' AND assigneeId IS NULL AND assigneeType IS NULL").get(taskId)) return;
        const entries = this.db.prepare("SELECT d.*, c.authorType, c.type AS commentType, c.taskId AS commentTaskId FROM task_dispatches d " +
          "LEFT JOIN comments c ON c.id=d.commentId WHERE d.taskId=? AND d.id<>? AND d.state NOT IN ('completed','outcome_required') ORDER BY d.seq")
          .all(taskId,dispatchId) as Array<RecoveryRow & {authorType: string; commentType: string; commentTaskId: string}>;
        if (entries.some(d=>d.state!=='pending' || d.runId!==null || d.attempts!==0 || d.agentId!==row.agentId ||
            d.sessionKey!==row.sessionKey || d.seq<=row.seq || d.authorType!=='human' || d.commentType!=='message' || d.commentTaskId!==taskId)) return;
        return exactSet(entries.map(d=>d.id)) ? entries : undefined;
      };
      if (!candidates(row)) return 'conflict';
      const conn = findConnection(row.agentId);
      if (!conn || !this.available(conn)) return 'agent_unavailable';
      if (!this.matchingMemory(conn,taskId,runId)) return 'conflict';
      const generation = conn.generation;
      const stored = this.session(taskId);
      const matchesBinding = (binding: any) => binding?.sessionId && binding.sessionId===stored?.sessionId &&
        binding.sessionKey===row.sessionKey && binding.agentId===row.agentId && binding.creationPending===0;
      if (!matchesBinding(stored) || conn.gatewayVersion!==ARCHIVE_FENCE_GATEWAY) return 'session_unverified';
      let archivedAt: number;
      try {
        const {session} = await this.request(conn,'sessions.describe',{key:row.sessionKey},10000);
        if (session?.key!==row.sessionKey || session.sessionId!==stored.sessionId || session.archived!==true ||
            session.archiveReason!=='manual' || !explicitlyIdle(session) || !timestamp(session.archivedAt) ||
            !(session.archivedAt>=Date.parse(row.createdAt) && session.archivedAt<=Date.now()) ||
            !expectedLifecycleRevision.trim() || session.lifecycleRevision!==expectedLifecycleRevision) return 'session_unverified';
        archivedAt = session.archivedAt;
      } catch { return 'session_unverified'; }

      const committed = this.db.transaction(()=>{
        const pending = candidates(inspect());
        if (!pending || !matchesBinding(this.session(taskId)) || !this.matchingMemory(conn,taskId,runId) || !this.available(conn) ||
            findConnection(row.agentId)!==conn || conn.generation!==generation || conn.gatewayVersion!==ARCHIVE_FENCE_GATEWAY) return false;
        const changed = this.db.prepare("UPDATE task_dispatches SET state='completed',errorCode=? WHERE id=? AND runId=? AND state='recovery' AND errorCode='recovery_required'")
          .run(RETIRED_WITHOUT_RETRY,dispatchId,runId).changes;
        if (changed!==1) return false;
        const cancel = this.db.prepare("UPDATE task_dispatches SET state='completed',errorCode='operator_cancelled_by_retirement' WHERE id=? AND state='pending' AND runId IS NULL");
        for (const item of pending) {
          if (cancel.run(item.id).changes!==1) throw new Error('retirement_pending_conflict');
        }
        this.db.prepare('UPDATE task_sessions SET cleanupPending=0 WHERE taskId=?').run(taskId);
        this.db.prepare("INSERT INTO activity(id,taskId,actorId,actorType,verb,humanRequested,meta) VALUES(?,?,?,'human','dispatch_retired',1,?)")
          .run(uuidv4(),taskId,actorId,JSON.stringify({dispatchId,runId,agentId:row.agentId,sessionId:stored.sessionId,
            archivedAt,lifecycleRevision:expectedLifecycleRevision,gatewayVersion:ARCHIVE_FENCE_GATEWAY,cancelPendingDispatchIds:pending.map(d=>d.id)}));
        return true;
      }).immediate();
      if (!committed) return 'conflict';
      if (conn.currentTaskId===taskId && conn.currentRunId===runId) {
        conn.currentTaskId=null;conn.currentRunId=null;
      }
      this.log(RETIRED_WITHOUT_RETRY,row);
      return 'reconciled';
    });
  }

  /** Called by all task status routes. Does not infer completion from task status. */
  statusChanged(task: any) {
    if (task.status!=='done') return;
    if (!this.session(task.id) && task.assigneeType==='agent' && task.assigneeId) {
      const agent=this.db.prepare('SELECT openclawAgentId FROM agents WHERE id=?').get(task.assigneeId) as any;
      if (agent) this.db.prepare('INSERT OR IGNORE INTO task_sessions(taskId,agentId,sessionKey) VALUES(?,?,?)').run(task.id,task.assigneeId,'agent:'+agent.openclawAgentId+':clawtask:'+task.id);
    }
    this.db.prepare('UPDATE task_sessions SET cleanupPending=1 WHERE taskId=?').run(task.id);
  }

  async cleanup(conn: Transport, taskId: string) {
    return this.serialized(taskId,async()=>{
      const row=this.session(taskId);
      const task=this.db.prepare('SELECT status FROM tasks WHERE id=?').get(taskId) as any;
      if (!row?.cleanupPending || row.agentId!==conn.agentId || row.cleanupAttempts>=3 || task?.status!=='done' || this.pending(taskId) || !this.available(conn)) return;
      let counted=false;
      try {
        const session=await this.describe(conn,row,true);
        // Missing active state is never treated as idle. Gateway includes queued work.
        if (session.hasActiveRun || this.pending(taskId) || !this.available(conn)) return;
        const fresh=this.db.prepare('SELECT status FROM tasks WHERE id=?').get(taskId) as any;
        if (fresh?.status!=='done') return;
        this.db.prepare('UPDATE task_sessions SET cleanupAttempts=cleanupAttempts+1 WHERE taskId=?').run(taskId);
        counted=true;
        if (!session.archived) {
          const patched=await this.request(conn,'sessions.patch',{key:row.sessionKey,agentId:conn.openclawAgentId,expectedSessionId:session.sessionId,archived:true},360000);
          if (patched?.ok!==true || patched.entry?.sessionId!==session.sessionId || patched.entry?.archivedAt===undefined) throw new Error('archive_unconfirmed');
        }
        this.db.prepare('UPDATE task_sessions SET cleanupPending=0,errorCode=NULL WHERE taskId=?').run(taskId);
        this.log('archived',row);
      } catch {
        // Keep done and keep explicit recovery state. Never print gateway text or prompts.
        this.db.prepare("UPDATE task_sessions SET errorCode='archive_failed',cleanupAttempts=cleanupAttempts+? WHERE taskId=?").run(counted?0:1,taskId);
        this.log('cleanup_failed',row,'archive_failed');
      }
    });
  }

  private async prepare(conn: Transport, row: Dispatch) {
    return this.serialized<false | { session: any; settings: TaskRuntime; revision: number }>(row.taskId,async()=>{
      this.remember(row);
      const task=this.db.prepare('SELECT * FROM tasks WHERE id=?').get(row.taskId) as any;
      if (!task || task.assigneeId!==conn.agentId || task.assigneeType!=='agent' || !['todo','in_progress','done'].includes(task.status)) return false;
      const operatorApproval = row.operatorApproved===1;
      if (operatorApproval && task.status!=='in_progress') return false;
      const stored=this.session(row.taskId);
      // A followup must target the original session. Never create its replacement.
      let session=await this.describe(conn,row,!!row.commentId || !!stored.sessionId);
      const settings: TaskRuntime = { modelOverride: task.modelOverride ?? null, thinkingOverride: task.thinkingOverride ?? null };
      if (validateTaskRuntime(settings)) throw new RuntimePreparationFailed();
      if (session?.hasActiveRun) throw new Error('session_active');
      if (operatorApproval && (session?.archived || !Array.isArray(session?.activeRunIds) || session.activeRunIds.length!==0)) throw new Error('approval_session_unverified');
      if (session?.archived) {
        const patched=await this.request(conn,'sessions.patch',{key:row.sessionKey,agentId:conn.openclawAgentId,expectedSessionId:session.sessionId,archived:false},360000);
        if (patched?.ok!==true || patched.entry?.sessionId!==session.sessionId || patched.entry?.archivedAt!==undefined) throw new Error('restore_unconfirmed');
        const restored=await this.describe(conn,row,true);
        if (restored.archived || restored.hasActiveRun) throw new Error('restore_unconfirmed');
        session=restored;
        this.db.prepare('UPDATE task_sessions SET cleanupAttempts=0,cleanupPending=0,errorCode=NULL WHERE taskId=?').run(row.taskId);
        this.log('restored',row);
      }
      if (!this.available(conn)) throw new Error('transport_lost');
      try {
        const creation: CreationHandoff = {
          begin: () => {
            const changed=this.db.prepare("UPDATE task_sessions SET creationPending=1 WHERE taskId=? AND agentId=? AND sessionKey=? AND sessionId IS NULL AND creationPending=0 AND EXISTS(SELECT 1 FROM task_dispatches WHERE id=? AND state='pending')")
              .run(row.taskId,row.agentId,row.sessionKey,row.id).changes;
            if (changed!==1) throw new Error('runtime_creation_conflict');
          },
          bind: id => {
            const changed=this.db.prepare("UPDATE task_sessions SET sessionId=?,creationPending=0 WHERE taskId=? AND agentId=? AND sessionKey=? AND sessionId IS NULL AND creationPending=1 AND EXISTS(SELECT 1 FROM task_dispatches WHERE id=? AND state='pending')")
              .run(id,row.taskId,row.agentId,row.sessionKey,row.id).changes;
            if (changed!==1) throw new Error('runtime_creation_bind_failed');
          },
        };
        const prepared = await this.runtime(conn,row,session,settings,creation);
        if (!prepared || typeof prepared.sessionId !== 'string' || (session && prepared.sessionId!==session.sessionId)) throw new Error('runtime_identity_changed');
        session=prepared;
        const bound=this.session(row.taskId);
        if (bound?.creationPending || bound?.sessionId!==session.sessionId) throw new Error('runtime_identity_unbound');
      } catch { throw new RuntimePreparationFailed(); }
      if (!this.available(conn)) throw new RuntimePreparationFailed();
      // Status or assignee can change while describe/restore is in flight.
      const fresh=this.db.prepare('SELECT * FROM tasks WHERE id=?').get(row.taskId) as any;
      if (fresh?.assigneeId!==conn.agentId || fresh.assigneeType!=='agent' || !['todo','in_progress','done'].includes(fresh.status)) return false;
      if (operatorApproval && fresh.status!=='in_progress') return false;
      if (fresh.runtimeRevision !== task.runtimeRevision) throw new RuntimePreparationFailed();
      if (row.commentId && fresh.status==='done') {
        this.db.prepare("UPDATE tasks SET status='in_progress',updatedAt=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND status='done'").run(row.taskId);
        this.reopened(row.taskId);
      }
      return { session, settings, revision: task.runtimeRevision };
    });
  }

  private claimNext(conn: Transport, deferredTasks: Set<string>): Dispatch | undefined {
    return this.db.transaction(()=>{
      let row=this.db.prepare(
        "SELECT d.* FROM task_dispatches d JOIN tasks t ON t.id=d.taskId WHERE d.agentId=? AND d.state='pending' AND t.assigneeId=d.agentId AND t.assigneeType='agent' AND t.status IN ('todo','in_progress','done')"+
        // Select only each task's head, even if that head is held or failed preparation on this pass.
        " AND NOT EXISTS(SELECT 1 FROM task_dispatches earlier WHERE earlier.taskId=d.taskId AND earlier.state='pending' AND earlier.seq<d.seq)"+
        " AND d.taskId NOT IN (SELECT value FROM json_each(?))"+
        " AND (d.operatorApproved=0 OR (t.status='in_progress' AND EXISTS(SELECT 1 FROM comments c WHERE c.id=d.commentId AND c.taskId=d.taskId AND "+APPROVAL_COMMENT+"))) ORDER BY d.seq LIMIT 1"
      ).get(conn.agentId,JSON.stringify([...deferredTasks])) as Dispatch | undefined;
      if (!row) {
        const task=this.db.prepare("SELECT t.* FROM tasks t WHERE assigneeId=? AND assigneeType='agent' AND status IN ('todo','in_progress') AND NOT EXISTS(SELECT 1 FROM task_dispatches d WHERE d.taskId=t.id) ORDER BY CASE priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END,createdAt LIMIT 1").get(conn.agentId) as any;
        if (!task) return;
        const id=uuidv4();
        this.db.prepare("INSERT INTO task_dispatches(id,taskId,agentId,sessionKey,state) VALUES(?,?,?,?,'pending')").run(id,task.id,conn.agentId,'agent:'+conn.openclawAgentId+':clawtask:'+task.id);
        row=this.db.prepare('SELECT * FROM task_dispatches WHERE id=?').get(id) as Dispatch;
      }
      return row;
    })();
  }

  /** Each pump uses at most three waits. Reconnect reconciles, never resubmits. */
  async pump(conn: Transport) {
    if (!this.available(conn)) return;
    if (this.pumps.has(conn.agentId)) {this.repump.add(conn.agentId);return;}
    this.pumps.add(conn.agentId);
    try {
      let row=this.owner(conn.agentId);
      if (!row && conn.currentTaskId) return; // Never replace a different in-memory owner.
      const deferredTasks = new Set<string>();
      while (this.available(conn)) {
        row=row ?? this.claimNext(conn,deferredTasks);
        if (!row) break;
        if (row.state==='pending') {
          let prepared: Awaited<ReturnType<RunControl['prepare']>> = false;
          try { prepared=await this.prepare(conn,row); }
          catch (error) {
            const code=error instanceof RuntimePreparationFailed ? 'runtime_preparation_failed' : 'restore_or_identity_failed';
            this.db.prepare("UPDATE task_dispatches SET errorCode=? WHERE id=? AND state='pending'").run(code,row.id);
            this.log('followup_retained',row,code);
          }
          if (!prepared) {
            if (row.operatorApproved!==1) break;
            deferredTasks.add(row.taskId); row=undefined; continue;
          }
          if (!this.available(conn)) break;
          // Freeze settings at submission; edits while preparing invalidate this attempt.
          // This synchronous transaction shares admission's SQLite write boundary.
          const frozen=JSON.stringify(prepared.settings);
          const revision=prepared.session.lifecycleRevision ?? null;
          const claimed=this.db.transaction(()=>this.db.prepare(
            "UPDATE task_dispatches SET state='submitting',runId=id,errorCode=NULL,runtimeSettings=?,runtimeSessionRevision=?"+
            " WHERE id=? AND state='pending' AND EXISTS(SELECT 1 FROM tasks WHERE id=task_dispatches.taskId AND runtimeRevision=? AND assigneeId=? AND assigneeType='agent' AND status IN ('todo','in_progress','done') AND (task_dispatches.operatorApproved=0 OR status='in_progress'))"+
            " AND (operatorApproved=0 OR EXISTS(SELECT 1 FROM comments c WHERE c.id=task_dispatches.commentId AND c.taskId=task_dispatches.taskId AND "+APPROVAL_COMMENT+"))"
          ).run(frozen,revision,row!.id,prepared.revision,conn.agentId).changes)();
          if (claimed!==1) {
            if (row.operatorApproved!==1) break;
            deferredTasks.add(row.taskId); row=undefined; continue;
          }
          row={...row,state:'submitting',runId:row.id,runtimeSettings:frozen,runtimeSessionRevision:revision};
          conn.currentTaskId=row.taskId;conn.currentRunId=row.runId;
          try {
            const task=this.db.prepare('SELECT * FROM tasks WHERE id=?').get(row.taskId);
            const comment=row.commentId ? this.db.prepare('SELECT * FROM comments WHERE id=?').get(row.commentId) : null;
            const accepted=await this.request(conn,'agent',{message:this.message(task,comment,conn),idempotencyKey:row.id,sessionKey:row.sessionKey,agentId:conn.openclawAgentId,...row.runtimeSessionRevision ? {expectedExistingSessionLifecycleRevision:row.runtimeSessionRevision} : {},...this.session(row.taskId)?.sessionId ? {expectedExistingSessionId:this.session(row.taskId).sessionId} : {}},15000);
            if (typeof accepted?.runId!=='string' || accepted.runId!==row.id) throw new Error('invalid_acceptance');
            this.db.prepare("UPDATE task_dispatches SET state='running',runId=? WHERE id=? AND runId=?").run(accepted.runId,row.id,row.id);
            row={...row,state:'running'};this.log('accepted',row);
            await this.describe(conn,row,true,true);
          } catch {
            this.retain(row,'acceptance_uncertain');break;
          }
        } else { conn.currentTaskId=row.taskId;conn.currentRunId=row.runId ?? row.id; }
        if (!await this.wait(conn,row)) break;
        row=undefined;
      }
      // Only explicitly tracked cleanup is recovered. Never sweep historical done tasks.
      if (this.available(conn)) {
        const rows=this.db.prepare('SELECT taskId FROM task_sessions WHERE agentId=? AND cleanupPending=1 AND cleanupAttempts<3').all(conn.agentId) as any[];
        for (const row of rows) await this.cleanup(conn,row.taskId);
      }
    } finally {
      this.pumps.delete(conn.agentId);
      if (this.repump.delete(conn.agentId) && this.available(conn)) await this.pump(conn);
    }
  }
  private retain(row: Dispatch, code: string) {
    this.db.prepare("UPDATE task_dispatches SET state='recovery',errorCode=? WHERE id=? AND runId=? AND "+OWNED).run(code,row.id,row.runId);
    this.log('ownership_retained',row,code);
  }
  private commitWaitObservation(row: Dispatch, observation: WaitObservation) {
    return this.db.transaction(() => {
      const owner = this.owner(row.agentId);
      const session = this.session(row.taskId);
      if (owner?.id !== row.id || owner.runId !== row.runId || owner.sessionKey !== row.sessionKey
        || session?.agentId !== row.agentId || session.sessionKey !== row.sessionKey
        || !session.sessionId?.trim() || session.creationPending) return null;
      const task = this.db.prepare('SELECT status FROM tasks WHERE id=?').get(row.taskId) as {status: string} | undefined;
      if (!task) return null;
      const outcome = ['done','blocked','archived'].includes(task.status);
      const state = outcome ? 'completed' : 'outcome_required';
      const changed = this.db.prepare('UPDATE task_dispatches SET state=?,errorCode=? WHERE id=? AND runId=? AND '+OWNED)
        .run(state,outcome ? null : 'terminal_without_task_outcome',row.id,row.runId).changes;
      if (changed !== 1) return null;
      this.db.prepare(
        'INSERT INTO task_run_end_observations (dispatchId,runId,agentId,sessionKey,sessionId,sessionRevision,status,startedAt,endedAt) '
        + 'VALUES (?,?,?,?,?,?,?,?,?)',
      ).run(row.id,row.runId,row.agentId,row.sessionKey,session.sessionId,owner.runtimeSessionRevision?.trim() ? owner.runtimeSessionRevision : null,
        observation.status,observation.startedAt,observation.endedAt);
      return { state, task };
    }).immediate();
  }

  private async wait(conn: Transport, row: Dispatch) {
    if (row.attempts>=6) {this.retain(row,'recovery_required');return false;}
    for (let attempt=0;attempt<Math.min(3,6-row.attempts) && this.available(conn);attempt++) {
      try {
        this.db.prepare('UPDATE task_dispatches SET attempts=attempts+1 WHERE id=?').run(row.id);
        const result=await this.request(conn,'agent.wait',{runId:row.runId ?? row.id,timeoutMs:300000},360000);
        this.log('wait',row);
        if (!this.available(conn) || this.owner(conn.agentId)?.id!==row.id || conn.currentRunId!==row.runId) return false;
        // Timeout can be an observation or run timeout: neither releases ownership here.
        const observation=classifyWaitResult(result,row.runId);
        if (observation==='restart') { this.retain(row,'wait_restart_observed');return false; }
        if (!observation) continue;
        let released;
        try { released=this.commitWaitObservation(row,observation); }
        catch { this.retain(row,'wait_observation_store_failed');return false; }
        if (!released) { this.retain(row,'terminal_identity_unverified');return false; }
        this.log(released.state,row);
        conn.currentTaskId=null;conn.currentRunId=null;
        if (released.task.status==='done') { this.statusChanged({...released.task,id:row.taskId});await this.cleanup(conn,row.taskId); }
        return true;
      } catch { this.retain(row,'wait_or_transport_failed');return false; }
    }
    this.retain(row,'wait_budget_exhausted');return false;
  }
}
