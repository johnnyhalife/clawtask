import { NextRequest, NextResponse } from 'next/server';
import { createHash, timingSafeEqual } from 'node:crypto';
import { getDb } from '@/db/db';
import { getAdapterService } from '@/lib/adapter';
import { configuredApprovalToken } from '@/lib/approval-token';
import { requireActor } from '@/lib/auth';
import { err, ok } from '@/lib/response';
import { resolveTaskId } from '@/lib/tasks';

const validId = (id: unknown): id is string => typeof id==='string' && /^[A-Za-z0-9_-]{1,128}$/.test(id);
const fields = ['dispatchId','runId','expectedLifecycleRevision','cancelPendingDispatchIds'];

export async function POST(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const actor = await requireActor(req);
  if (actor instanceof NextResponse) return actor;
  if (actor.actorType!=='human') return err('FORBIDDEN','Only an authenticated human can retire a dispatch',403);
  const db = getDb();
  const expected = configuredApprovalToken(db);
  if (!expected) return err('APPROVAL_NOT_CONFIGURED','Set a separate operator approval token before retiring dispatches',503);
  const supplied = req.headers.get('x-clawtask-approval-token');
  const digest = (value: string) => createHash('sha256').update(value).digest();
  if (!supplied || !timingSafeEqual(digest(expected),digest(supplied))) {
    return err('APPROVAL_FORBIDDEN','A valid operator approval token is required',403);
  }
  const body = await req.json().catch(()=>null);
  const {dispatchId,runId,expectedLifecycleRevision,cancelPendingDispatchIds} = body ?? {};
  if (!body || Object.keys(body).some(key=>!fields.includes(key)) || !validId(dispatchId) || !validId(runId) ||
      typeof expectedLifecycleRevision!=='string' || !expectedLifecycleRevision.trim() || expectedLifecycleRevision.length>256 ||
      !Array.isArray(cancelPendingDispatchIds) || cancelPendingDispatchIds.length>100 || !cancelPendingDispatchIds.every(validId) ||
      new Set(cancelPendingDispatchIds).size!==cancelPendingDispatchIds.length || cancelPendingDispatchIds.includes(dispatchId)) {
    return err('INVALID_RETIREMENT','Specify the exact dispatch, run, archive revision and all pending dispatch IDs to cancel',400);
  }
  const {id} = await props.params;
  const taskId = resolveTaskId(db,id);
  if (!taskId) return err('NOT_FOUND','Task not found',404);
  const result = await getAdapterService().retireDispatch({taskId,actorId:actor.actorId,
    dispatchId,runId,expectedLifecycleRevision,cancelPendingDispatchIds});
  if (result==='reconciled' || result==='already_reconciled') return ok({dispatchId,runId,result});
  if (result==='agent_unavailable') return err('AGENT_UNAVAILABLE','The original agent connection is not ready',503);
  if (result==='session_unverified') return err('SESSION_UNVERIFIED','The original session is not verified manually archived, fenced and idle',409);
  return err('RECOVERY_CONFLICT','The exact dispatch, detached task or pending selection is no longer eligible',409);
}
