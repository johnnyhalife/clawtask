import { createServer, request as httpRequest, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { expect, test } from '@playwright/test';

test('eight issue tabs share one HTTP/1.1 stream and recover live updates', async ({ browser, request, baseURL }) => {
  const upstream = new URL(baseURL!);
  const streams = new Set<ServerResponse>();
  let connected = 0;
  let peak = 0;
  let offline = false;
  // Count actual streams, including requests from a SharedWorker. Only the
  // browser goes through this HTTP/1.1 proxy; fixture writes use the test server.
  const server = createServer((req, res) => {
    const isSse = req.url === '/api/v1/sse';
    if (isSse && offline) {
      res.writeHead(503).end();
      return;
    }
    const outbound = httpRequest(new URL(req.url!, upstream), { method: req.method, headers: req.headers }, (reply) => {
      res.writeHead(reply.statusCode!, reply.headers);
      if (isSse && reply.statusCode === 200) {
        streams.add(res);
        connected++;
        peak = Math.max(peak, streams.size);
      }
      reply.on('error', () => res.destroy());
      reply.pipe(res);
    });
    res.once('close', () => {
      streams.delete(res);
      outbound.destroy();
    });
    outbound.on('error', () => res.destroy());
    req.pipe(outbound);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const context = await browser.newContext({ serviceWorkers: 'block' });
  try {
    const auth = await request.get('/api/v1/auth/token');
    expect(auth.ok()).toBeTruthy();
    const headers = { Authorization: 'Bearer ' + (await auth.json()).data.token };
    const issues: Array<{ id: string; issueId: string; title: string }> = [];
    for (let index = 0; index < 8; index++) {
      const result = await request.post('/api/v1/tasks', { data: { title: 'Shared SSE issue ' + index }, headers });
      expect(result.status()).toBe(201);
      issues.push((await result.json()).data as { id: string; issueId: string; title: string });
    }
    const pages = [];
    for (const issue of issues) {
      const page = await context.newPage();
      await page.goto(origin + '/issues/' + issue.issueId, { waitUntil: 'commit', timeout: 6000 });
      await expect(page.getByRole('heading', { name: issue.title })).toBeVisible({ timeout: 6000 });
      pages.push(page);
    }
    await expect.poll(() => streams.size).toBe(1);
    expect(peak).toBe(1);

    async function comment(index: number, content: string) {
      const response = await request.post('/api/v1/tasks/' + issues[index].id + '/comments', { data: { content }, headers });
      expect(response.status()).toBe(201);
    }

    for (const index of [0, 7]) await comment(index, 'Live before closing the first tab');
    for (const index of [0, 7]) await expect(pages[index].getByText('Live before closing the first tab')).toBeVisible();
    await pages[0].close();
    await comment(7, 'Live after closing the first tab');
    await expect(pages[7].getByText('Live after closing the first tab')).toBeVisible();
    expect(connected).toBe(1);

    offline = true;
    for (const stream of streams) stream.destroy();
    await expect.poll(() => streams.size).toBe(0);
    await comment(7, 'Missed while disconnected');
    offline = false;
    await expect(pages[7].getByText('Missed while disconnected')).toBeVisible({ timeout: 10000 });
    await comment(1, 'Live after reconnect');
    await expect(pages[1].getByText('Live after reconnect')).toBeVisible();
    expect(peak).toBe(1);
    expect(connected).toBe(2);
    await Promise.all(pages.slice(1).map(page => page.close()));
    await expect.poll(() => streams.size).toBe(0);
  } finally {
    await context.close();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
