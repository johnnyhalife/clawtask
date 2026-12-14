import type { NextRequest } from 'next/server';
import { createHash, timingSafeEqual } from 'node:crypto';
import { getDb } from '@/db/db';
import { parseApprovalDecision, recordApprovalDecision } from '@/lib/approval-requests';
import { requireActor } from '@/lib/auth';
import { configuredApprovalToken } from '@/lib/approval-token';
import { err, ok } from '@/lib/response';
import { resolveTaskId } from '@/lib/tasks';

type Props = { params: Promise<{ id: string; requestId: string }> };

export async function POST(req: NextRequest, props: Props) {
  const actor = await requireActor(req);
  if (actor instanceof Response) return actor;
  if (actor.actorType !== 'human') return err('FORBIDDEN', 'Only a human can decide an approval request', 403);
  const { id, requestId } = await props.params;
  const body = await req.json().catch(() => null);
  const db = getDb();
  const expected = configuredApprovalToken(db);
  if (!expected) {
    return err('APPROVAL_NOT_CONFIGURED', 'Set a separate operator approval token on the server before recording decisions', 503);
  }
  const supplied = req.headers.get('x-clawtask-approval-token');
  const digest = (value: string) => createHash('sha256').update(value).digest();
  if (!supplied || !timingSafeEqual(digest(expected), digest(supplied))) {
    return err('APPROVAL_FORBIDDEN', 'A valid operator approval token is required', 403);
  }
  const decision = parseApprovalDecision(body);
  if (!decision) return err('INVALID_APPROVAL_DECISION', 'Expected an approved or rejected decision', 400);
  const taskId = resolveTaskId(db, id);
  if (!taskId) return err('NOT_FOUND', 'Task not found', 404);
  const result = recordApprovalDecision(db, taskId, requestId, actor.actorId, decision);
  if (result.kind === 'not_found') return err('NOT_FOUND', 'Approval request not found on this task', 404);
  if ('receipt' in result) return ok(result.receipt, result.kind === 'created' ? 201 : 200);
  return err('APPROVAL_DECISION_CONFLICT', 'The request is no longer eligible or already has a different decision. Refresh the approval requests.', 409);
}
