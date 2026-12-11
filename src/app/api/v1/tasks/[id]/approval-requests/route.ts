import type { NextRequest } from 'next/server';
import { getDb } from '@/db/db';
import { listApprovalProposals, parseApprovalProposal, recordApprovalProposal } from '@/lib/approval-requests';
import { requireActor } from '@/lib/auth';
import { err, ok } from '@/lib/response';
import { resolveTaskId } from '@/lib/tasks';

type Props = { params: Promise<{ id: string }> };

export async function GET(req: NextRequest, props: Props) {
  const actor = await requireActor(req);
  if (actor instanceof Response) return actor;
  if (actor.actorType === 'external') return err('FORBIDDEN', 'Approval requests require a human or the assigned agent', 403);
  const db = getDb();
  const taskId = resolveTaskId(db, (await props.params).id);
  if (!taskId) return err('NOT_FOUND', 'Task not found', 404);
  if (actor.actorType === 'agent' && !db.prepare("SELECT 1 FROM tasks WHERE id=? AND assigneeId=? AND assigneeType='agent'").get(taskId, actor.actorId)) {
    return err('FORBIDDEN', 'Only the assigned agent can read its proposals', 403);
  }
  return ok(listApprovalProposals(db, taskId, actor.actorType === 'agent' ? actor.actorId : undefined));
}

export async function POST(req: NextRequest, props: Props) {
  const actor = await requireActor(req);
  if (actor instanceof Response) return actor;
  if (actor.actorType !== 'agent') return err('FORBIDDEN', 'Only the assigned agent can propose an approval request', 403);
  const proposal = parseApprovalProposal(await req.json().catch(() => null));
  if (!proposal) return err('INVALID_APPROVAL_REQUEST', 'Expected dispatchId, runId, action, scope and a Git checkpoint', 400);
  const db = getDb();
  const taskId = resolveTaskId(db, (await props.params).id);
  if (!taskId) return err('NOT_FOUND', 'Task not found', 404);
  const result = recordApprovalProposal(db, taskId, actor.actorId, proposal);
  if (result.kind === 'forbidden') return err('FORBIDDEN', 'Only the assigned agent can propose an approval request', 403);
  if ('request' in result) return ok(result.request, result.kind === 'created' ? 201 : 200);
  return err('APPROVAL_REQUEST_CONFLICT', 'Proposal differs from the recorded request or the exact active dispatch and session cannot be bound', 409);
}
