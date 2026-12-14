import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/db/db';
import { getAdapterService } from '@/lib/adapter';
import { requireActor } from '@/lib/auth';
import { err, ok } from '@/lib/response';
import { AssignmentConflict } from '@/lib/run-store';
import { resolveTaskId } from '@/lib/tasks';

const validId = (id: unknown): id is string => typeof id==='string' && /^[A-Za-z0-9_-]{1,128}$/.test(id);
const fields = ['dispatchId','runId','approvalCommentId','skipCommentIds','successorTaskId'];

export async function POST(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const actor = await requireActor(req);
  if (actor instanceof NextResponse) return actor;
  if (actor.actorType!=='human') return err('FORBIDDEN','Only an authenticated human can resume an approval',403);

  const body = await req.json().catch(()=>null);
  const {dispatchId,runId,approvalCommentId,skipCommentIds,successorTaskId} = body ?? {};
  if (!body || Object.keys(body).some(key=>!fields.includes(key)) || !validId(dispatchId) || !validId(runId) ||
      !validId(approvalCommentId) || (successorTaskId!==undefined && !validId(successorTaskId)) ||
      !Array.isArray(skipCommentIds) || skipCommentIds.length>100 ||
      !skipCommentIds.every(validId) || new Set(skipCommentIds).size!==skipCommentIds.length || skipCommentIds.includes(approvalCommentId)) {
    return err('INVALID_APPROVAL_RECOVERY','Specify exact dispatch, run and approval comment IDs, and explicitly list any skipped comments',400);
  }
  const {id} = await props.params;
  const taskId = resolveTaskId(getDb(),id);
  if (!taskId) return err('NOT_FOUND','Task not found',404);
  const successor = successorTaskId===undefined ? undefined : resolveTaskId(getDb(),successorTaskId);
  if (successorTaskId!==undefined && !successor) return err('NOT_FOUND','Successor task not found',404);
  if (successor===taskId) return err('INVALID_APPROVAL_RECOVERY','The successor must be a different task',400);
  let result;
  try {
    result = await getAdapterService().resumeApproved({taskId,dispatchId,runId,approvalCommentId,skipCommentIds,actorId:actor.actorId,
      ...successor ? {successorTaskId:successor} : {}});
  } catch (error) {
    if (error instanceof AssignmentConflict) return err('ASSIGNMENT_CONFLICT',error.message,409);
    throw error;
  }
  if (result==='reconciled' || result==='already_reconciled') return ok({dispatchId,runId,approvalCommentId,successorTaskId:successor,result});
  if (result==='agent_unavailable') return err('AGENT_UNAVAILABLE','The original agent connection is not ready',503);
  if (result==='run_unverified') return err('RUN_UNVERIFIED','The Gateway did not confirm a final receipt for the original run',409);
  if (result==='session_unverified') return err('SESSION_UNVERIFIED',successor ? 'The original session is not verified archived, fenced and idle' : 'The original session is not verified unarchived and idle',409);
  return err('RECOVERY_CONFLICT','The exact dispatch, approval and skipped comments are no longer eligible for recovery',409);
}
