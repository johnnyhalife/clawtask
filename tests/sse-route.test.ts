import assert from 'node:assert/strict';
import { test } from 'node:test';

import { GET } from '../src/app/api/v1/sse/route';
import { broadcastSse } from '../src/lib/sse';

const openStream: (request: Request) => Promise<Response> = GET;
const request = (signal?: AbortSignal) => new Request('http://localhost/api/v1/sse', { signal });
const writers = () => globalThis.__clawtask_sse_writers?.size ?? 0;
const decoder = new TextDecoder();

test('cancel releases only the disconnected stream writer and heartbeat', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const clear = t.mock.method(globalThis, 'clearInterval');
  const baseline = writers();
  const disconnected = (await openStream(request())).body!.getReader();
  const remaining = (await openStream(request())).body!.getReader();
  try {
    assert.equal(writers(), baseline + 2);
    assert.equal(decoder.decode((await remaining.read()).value), 'data: {"type":"connected"}\n\n');
    await disconnected.cancel();
    assert.equal(writers(), baseline + 1);
    assert.equal(clear.mock.callCount(), 1);

    const event = { type: 'task.deleted', data: { id: 'fixture' } } as const;
    broadcastSse(event);
    assert.equal(decoder.decode((await remaining.read()).value), 'data: {"type":"task.deleted","data":{"id":"fixture"}}\n\n');
    t.mock.timers.tick(30000);
    assert.equal(decoder.decode((await remaining.read()).value), ': heartbeat\n\n');
    assert.equal(clear.mock.callCount(), 1);
  } finally {
    await remaining.cancel();
    await disconnected.cancel();
  }
  assert.equal(writers(), baseline);
  assert.equal(clear.mock.callCount(), 2);
});

test('request abort promptly closes the reader and releases resources once', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const clear = t.mock.method(globalThis, 'clearInterval');
  const baseline = writers();
  const client = new AbortController();
  const reader = (await openStream(request(client.signal))).body!.getReader();
  try {
    assert.equal((await reader.read()).done, false);
    assert.equal(writers(), baseline + 1);
    client.abort();
    assert.equal(writers(), baseline);
    assert.equal(clear.mock.callCount(), 1);
    assert.equal((await reader.read()).done, true);
  } finally {
    await reader.cancel();
  }
  assert.equal(clear.mock.callCount(), 1);
});

test('an already-aborted request does not start a writer or heartbeat', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const interval = t.mock.method(globalThis, 'setInterval');
  const baseline = writers();
  const client = new AbortController();
  client.abort();
  const reader = (await openStream(request(client.signal))).body!.getReader();
  try {
    assert.equal(writers(), baseline);
    assert.equal(interval.mock.callCount(), 0);
    assert.equal((await reader.read()).done, true);
  } finally {
    await reader.cancel();
  }
});
