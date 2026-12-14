import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/db/db';
import { getAdapterService } from '@/lib/adapter';
import { requireActor } from '@/lib/auth';
import { err, ok } from '@/lib/response';
import { resolveTaskId } from '@/lib/tasks';

export async function POST(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const actor = await requireActor(req);
  if (actor instanceof NextResponse) return actor;
  if (actor.actorType!=='human') return err('FORBIDDEN','Only an authenticated human can reconcile a dispatch',403);

  const body = await req.json().catch(()=>null);
  const {dispatchId,evidence} = body ?? {};
  if (typeof dispatchId!=='string' || !/^[A-Za-z0-9_-]{1,128}$/.test(dispatchId) ||
      typeof evidence?.runId!=='string' || evidence.runId.length>128 ||
      typeof evidence.endedAt!=='string' || evidence.endedAt.length!==24 ||
      typeof evidence.event!=='string' || evidence.event.length>180) {
    return err('INVALID_EVIDENCE','An exact dispatch ID, run ID, UTC end timestamp and terminal event are required',400);
  }
  const {id} = await props.params;
  const taskId = resolveTaskId(getDb(),id);
  if (!taskId) return err('NOT_FOUND','Task not found',404);
  const {runId,endedAt,event} = evidence;
  const result = await getAdapterService().reconcileDispatch({taskId,dispatchId,actorId:actor.actorId,evidence:{runId,endedAt,event}});
  if (result==='reconciled' || result==='already_reconciled') return ok({dispatchId,runId,result});
  if (result==='invalid_evidence') return err('INVALID_EVIDENCE','The terminal event or timestamp does not match the saved run',400);
  if (result==='agent_unavailable') return err('AGENT_UNAVAILABLE','The original agent connection is not ready',503);
  if (result==='session_unverified') return err('SESSION_UNVERIFIED','The original session is not verified archived and idle',409);
  return err('RECOVERY_CONFLICT','The exact dispatch is not eligible for reconciliation',409);
}
