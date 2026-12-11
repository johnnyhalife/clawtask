'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { getToken } from '@/hooks/useApi';
import type { ApprovalChoice, ApprovalDecision } from '@/lib/approval-requests';

interface RequestView {
  id: string;
  action: string;
  scope: string;
  checkpoint: { ref: string; commit: string };
  decisionAvailable: boolean;
  decision?: ApprovalDecision;
}

async function approvalFetch(url: string, signal: AbortSignal, selection?: { choice: ApprovalChoice; operatorToken: string }) {
  const token = await getToken();
  const res = await fetch(url, {
    signal,
    cache: 'no-store',
    headers: { Authorization: 'Bearer ' + token, ...(selection ? {
      'Content-Type': 'application/json', 'X-ClawTask-Approval-Token': selection.operatorToken,
    } : {}) },
    ...(selection ? { method: 'POST', body: JSON.stringify({ decision: selection.choice }) } : {}),
  });
  const payload = await res.json();
  if (!res.ok || !payload.ok) throw new Error(payload.error?.message || 'Request failed');
  return payload.data;
}

const control = 'rounded border border-[var(--color-base-300)] px-3 py-1.5 disabled:opacity-60';

export function TaskApprovalRequests({ taskId }: { taskId: string }) {
  const panelId = useId();
  const url = '/api/v1/tasks/' + encodeURIComponent(taskId) + '/approval-requests';
  const [open, setOpen] = useState(false);
  const [requests, setRequests] = useState<RequestView[] | null>(null);
  const [draft, setDraft] = useState<{ id: string; choice: ApprovalChoice } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const active = useRef<AbortController | null>(null);
  const operatorInput = useRef<HTMLInputElement>(null);

  const perform = useCallback(async (selection?: { id: string; choice: ApprovalChoice; operatorToken: string }) => {
    if (active.current && !active.current.signal.aborted) return;
    const attempt = new AbortController();
    active.current = attempt;
    setBusy(true);
    setDraft(null);
    setError('');
    try {
      if (selection) {
        const receipt: ApprovalDecision = await approvalFetch(url + '/' + encodeURIComponent(selection.id) + '/decision', attempt.signal, selection);
        if (attempt.signal.aborted) return;
        if (receipt?.requestId !== selection.id || receipt.decision !== selection.choice || !receipt.actorId || !receipt.createdAt) {
          throw new Error('Unexpected decision receipt');
        }
        setRequests(items => items?.map(item => item.id === selection.id
          ? { ...item, decisionAvailable: false, decision: receipt } : item) ?? null);
      } else {
        const items = await approvalFetch(url, attempt.signal);
        if (attempt.signal.aborted) return;
        if (!Array.isArray(items)) throw new Error('Unexpected approval request list');
        setRequests(items);
      }
    } catch (err) {
      if (attempt.signal.aborted) return;
      const message = err instanceof Error ? err.message : 'Request failed';
      setError(selection ? 'Decision not confirmed. Refresh approval requests before trying again. ' + message : message);
    } finally {
      if (active.current === attempt) {
        active.current = null;
        if (!attempt.signal.aborted) setBusy(false);
      }
    }
  }, [url]);

  useEffect(() => {
    if (open) void perform();
    return () => { active.current?.abort(); };
  }, [open, perform]);

  return <section className="space-y-2 text-sm min-w-0" style={{ color: 'var(--color-base-800)' }}>
    <button type="button" className={control} aria-expanded={open} aria-controls={panelId} disabled={busy}
      onClick={() => setOpen(value => !value)}>Approval requests</button>
    {open && <div id={panelId} className="space-y-3" aria-busy={busy}>
      <p>Review the exact action, scope and checkpoint. Recording a decision does not start or resume a run.</p>
      <button type="button" className={control} disabled={busy} onClick={() => void perform()}>Refresh approval requests</button>
      {busy && <p role="status">{requests ? 'Working…' : 'Loading approval requests…'}</p>}
      {error && <p role="alert">{error}</p>}
      {!busy && !error && requests?.length === 0 && <p>No approval requests.</p>}
      {requests?.map(item => <article key={item.id} className="rounded border border-[var(--color-base-300)] p-3 space-y-2">
        <dl className="space-y-1">
          <dt className="font-semibold">Action</dt><dd className="break-words">{item.action}</dd>
          <dt className="font-semibold">Scope</dt><dd className="break-words">{item.scope}</dd>
          <dt className="font-semibold">Git ref</dt><dd className="break-all font-mono">{item.checkpoint.ref}</dd>
          <dt className="font-semibold">Commit</dt><dd className="break-all font-mono">{item.checkpoint.commit}</dd>
        </dl>
        {item.decision ? <p role="status">{item.decision.decision === 'approved' ? 'Approval recorded' : 'Rejection recorded'}</p>
          : !item.decisionAvailable ? <p>No longer eligible for a decision.</p>
          : !error && (draft?.id === item.id ? <form className="space-y-2" onSubmit={event => {
            event.preventDefault();
            const input = operatorInput.current;
            if (!input?.value) return;
            const token = input.value;
            input.value = '';
            void perform({ ...draft, operatorToken: token });
          }}>
            <label className="block">Operator approval token
              <input ref={operatorInput} type="password" required autoComplete="off" disabled={busy}
                className="block w-full max-w-sm rounded border border-[var(--color-base-300)] bg-transparent p-2" />
            </label>
            <div className="flex flex-wrap gap-2">
              <button type="submit" className={control} disabled={busy}>
                {draft.choice === 'approved' ? 'Confirm approval' : 'Confirm rejection'}
              </button>
              <button type="button" className={control} disabled={busy} onClick={() => setDraft(null)}>Cancel</button>
            </div>
          </form> : <div className="flex flex-wrap gap-2">
            <button type="button" className={control} disabled={busy || !!draft} onClick={() => setDraft({ id: item.id, choice: 'approved' })}>Approve</button>
            <button type="button" className={control} disabled={busy || !!draft} onClick={() => setDraft({ id: item.id, choice: 'rejected' })}>Reject</button>
          </div>)}
      </article>)}
    </div>}
  </section>;
}
