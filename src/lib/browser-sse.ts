import type { SseEvent } from '@/types';

type Subscriber = { event: (event: SseEvent) => void; reconnect?: () => void };
const subscribers = new Set<Subscriber>();
let stop: (() => void) | undefined;
let hasConnected = false;

function receive(data: string) {
  let frame: SseEvent | { type: 'connected' };
  try { frame = JSON.parse(data); } catch { return; }
  if (!frame || typeof frame.type !== 'string') return;
  const repeat = hasConnected;
  if (frame.type === 'connected') hasConnected = true;
  for (const sub of subscribers) {
    try {
      if (frame.type !== 'connected') sub.event(frame);
      else if (repeat) sub.reconnect?.();
    } catch (error) {
      // A broken subscriber should not suppress updates for the others.
      console.error('ClawTask SSE subscriber failed', error);
    }
  }
}

function direct() {
  let source: EventSource | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  function connect() {
    const current = new EventSource('/api/v1/sse');
    source = current;
    current.onmessage = ({ data }) => { if (source === current) receive(data); };
    current.onerror = () => {
      if (source !== current) return;
      current.close();
      source = undefined;
      retry = setTimeout(connect, 3000);
    };
  }
  connect();
  return () => {
    clearTimeout(retry);
    source?.close();
    source = undefined;
  };
}

function transport() {
  let worker: SharedWorker;
  try { worker = new SharedWorker('/sse-worker.js', { name: 'clawtask-sse' }); }
  catch { return direct(); }

  const { port } = worker;
  let current = true;
  let stopFallback: (() => void) | undefined;
  const boot = setTimeout(fallback, 5000);

  function detach() {
    current = false;
    clearTimeout(boot);
    worker.onerror = null;
    port.onmessage = null;
    port.postMessage('unsubscribe');
    port.close();
  }

  function fallback() {
    if (!current) return;
    detach();
    stopFallback = direct();
  }

  worker.onerror = fallback;
  port.onmessage = ({ data }) => {
    if (!current) return;
    if (data?.type === 'ready') clearTimeout(boot);
    else if (data?.type === 'unsupported') fallback();
    else if (typeof data === 'string') receive(data);
  };
  return () => {
    if (current) detach();
    stopFallback?.();
  };
}

function start() {
  if (!stop && subscribers.size) stop = transport();
}

function pause() {
  stop?.();
  stop = undefined;
}

export function subscribeToSse(sub: Subscriber) {
  subscribers.add(sub);
  if (subscribers.size === 1) {
    window.addEventListener('pagehide', pause);
    window.addEventListener('pageshow', start);
    start();
  }
  return () => {
    subscribers.delete(sub);
    if (!subscribers.size) {
      window.removeEventListener('pagehide', pause);
      window.removeEventListener('pageshow', start);
      pause();
      hasConnected = false;
    }
  };
}
