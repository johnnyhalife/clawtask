import { test, expect } from '@playwright/test';

for (const width of [1440, 390]) {
  test('review and record the exact checkpoint on a ' + width + 'px issue page', async ({ page }) => {
    await page.setViewportSize({ width, height: 850 });
    const task = { id: 'fixture', issueId: 'TEST-901', title: 'Checkpoint browser fixture', status: 'in_progress', priority: 'medium',
      assigneeType: 'agent', assigneeId: 'agent', tags: [], subtasks: [], createdAt: '2026-12-11', updatedAt: '2026-12-11' };
    const proposal = { id: 'checkpoint-1', action: 'Continue reviewed work', scope: 'Only the exact reviewed commit',
      checkpoint: { ref: 'refs/heads/fix/' + 'long'.repeat(24), commit: 'c'.repeat(64) } };
    const base = '/api/v1/tasks/fixture/approval-requests';
    const decision = width === 390 ? 'rejected' : 'approved';
    const verb = decision === 'approved' ? 'Approve' : 'Reject';
    const noun = decision === 'approved' ? 'approval' : 'rejection';
    const confirmation = decision === 'approved' ? 'Approval recorded' : 'Rejection recorded';
    const receipt = { requestId: proposal.id, actorId: 'human', decision, createdAt: '2026-12-11T00:00:00Z' };
    let saved = false;
    const writes: unknown[] = [];
    await page.route('**/api/**', async route => {
      const req = route.request();
      const url = new URL(req.url());
      let data: unknown = [];
      if (url.pathname.endsWith('/auth/token')) data = { token: 'fixture-human' };
      else if (url.pathname === '/api/v1/tasks') data = { tasks: [task], total: 1 };
      else if (url.pathname === '/api/v1/tasks/test-901') data = task;
      else if (url.pathname === base) {
        expect(req.headers().authorization).toBe('Bearer fixture-human');
        data = [{ ...proposal, decisionAvailable: !saved, ...(saved ? { decision: receipt } : {}) }];
      } else if (url.pathname === base + '/checkpoint-1/decision') {
        expect(req.method()).toBe('POST');
        expect(req.headers().authorization).toBe('Bearer fixture-human');
        expect(req.headers()['x-clawtask-approval-token']).toBe('fixture-decision-credential');
        writes.push(req.postDataJSON());
        saved = true;
        await route.fulfill({ status: 201, json: { ok: true, data: receipt } });
        return;
      }
      await route.fulfill({ json: { ok: true, data } });
    });
    await page.goto('/issues/test-901');
    await page.getByRole('button', { name: 'Approval requests', exact: true }).click();
    await expect(page.getByText(proposal.action)).toBeVisible();
    for (const value of [proposal.scope, proposal.checkpoint.ref, proposal.checkpoint.commit]) await expect(page.getByText(value, { exact: true })).toBeVisible();
    const content = page.getByRole('region', { name: 'Issue content' });
    expect(await content.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await page.getByRole('button', { name: verb, exact: true }).click();
    expect(writes).toEqual([]);
    await page.getByLabel('Operator approval token').fill('fixture-decision-credential');
    await page.getByRole('button', { name: 'Confirm ' + noun, exact: true }).click();
    await expect(page.getByText(confirmation, { exact: true })).toBeVisible();
    expect(writes).toEqual([{ decision }]);
    await page.reload();
    await page.getByRole('button', { name: 'Approval requests', exact: true }).click();
    await expect(page.getByText(confirmation, { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Approve', exact: true })).toHaveCount(0);
    expect(writes).toEqual([{ decision }]);
  });
}
