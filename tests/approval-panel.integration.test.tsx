import './dom-setup';
import assert from 'node:assert/strict';
import { test, afterEach } from 'node:test';
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import { TaskApprovalRequests } from '../src/components/task/TaskApprovalRequests';

const base = '/api/v1/tasks/task/approval-requests';
const commit = '1'.repeat(40);
const proposal = { id: 'request-1', action: 'Publish reviewed work', scope: 'Only the review ref', checkpoint: { kind: 'git', ref: 'refs/heads/exact', commit }, decisionAvailable: true };
const originalFetch = globalThis.fetch;
const q = () => within(document.body);
const response = (data: unknown) => Response.json({ ok: true, data });
afterEach(() => { cleanup(); globalThis.fetch = originalFetch; localStorage.clear(); });

function open() {
  render(<TaskApprovalRequests taskId="task" />);
  fireEvent.click(q().getByRole('button', { name: 'Approval requests' }));
}

test('displays exact scope and commit; an ambiguous response requires readback before another write', async () => {
  const calls: unknown[] = [];
  let receipt: undefined | { requestId: string; actorId: string; decision: 'approved'; createdAt: string };
  globalThis.fetch = async (url, init) => {
    if (url === '/api/v1/auth/token') return response({ token: 'synthetic' });
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer synthetic');
    if (url === base) return response([{ ...proposal, decisionAvailable: !receipt, decision: receipt }]);
    assert.equal(url, base + '/request-1/decision');
    assert.equal(new Headers(init?.headers).get('x-clawtask-approval-token'), 'operator-fixture');
    calls.push(JSON.parse(String(init?.body)));
    receipt = { requestId: proposal.id, actorId: 'human', decision: 'approved', createdAt: '2026-12-11T00:00:00.000Z' };
    throw new Error('Connection lost');
  };
  open();
  await q().findByText(proposal.action);
  assert.ok(q().getByText(proposal.scope));
  assert.ok(q().getByText(proposal.checkpoint.ref));
  assert.ok(q().getByText(commit));
  fireEvent.click(q().getByRole('button', { name: 'Approve' }));
  assert.deepEqual(calls, []);
  assert.equal(q().getByLabelText('Operator approval token').getAttribute('type'), 'password');
  fireEvent.change(q().getByLabelText('Operator approval token'), { target: { value: 'operator-fixture' } });
  fireEvent.click(q().getByRole('button', { name: 'Confirm approval' }));
  await q().findByRole('alert');
  assert.ok(!Object.values(localStorage).includes('operator-fixture'));
  assert.deepEqual(calls, [{ decision: 'approved' }]);
  assert.equal(q().queryByText('Approval recorded'), null);
  assert.equal(q().queryByRole('button', { name: 'Confirm approval' }), null);
  fireEvent.click(q().getByRole('button', { name: 'Refresh approval requests' }));
  await q().findByText('Approval recorded');
  assert.equal(q().queryByRole('button', { name: 'Reject' }), null);
});

test('shows unavailable proposals as read-only and records rejection for only the selected request', async () => {
  const calls: unknown[] = [];
  globalThis.fetch = async (url, init) => {
    if (url === '/api/v1/auth/token') return response({ token: 'synthetic' });
    if (url === base) return response([{ ...proposal, id: 'old', action: 'Old work', decisionAvailable: false }, proposal]);
    assert.equal(url, base + '/request-1/decision');
    assert.equal(new Headers(init?.headers).get('x-clawtask-approval-token'), 'operator-fixture');
    calls.push(JSON.parse(String(init?.body)));
    return response({ requestId: 'request-1', actorId: 'human', decision: 'rejected', createdAt: '2026-12-11T00:00:00Z' });
  };
  open();
  await q().findByText('No longer eligible for a decision.');
  fireEvent.click(q().getByRole('button', { name: 'Reject' }));
  assert.equal(q().getByLabelText('Operator approval token').getAttribute('type'), 'password');
  fireEvent.change(q().getByLabelText('Operator approval token'), { target: { value: 'operator-fixture' } });
  fireEvent.click(q().getByRole('button', { name: 'Confirm rejection' }));
  await q().findByText('Rejection recorded');
  assert.deepEqual(calls, [{ decision: 'rejected' }]);
  await waitFor(() => assert.equal(q().queryByRole('button', { name: 'Approve' }), null));
});
