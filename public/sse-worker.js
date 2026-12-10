// One EventSource per same-origin SharedWorker, not per tab or React hook.
const ports = new Set();
let source;
let retry;
let connected = false;

function disconnect(port) {
  if (!ports.delete(port)) return;
  port.close();
  if (!ports.size) {
    clearTimeout(retry);
    retry = undefined;
    source?.close();
    source = undefined;
    connected = false;
  }
}

function connect() {
  retry = undefined;
  if (source || !ports.size) return;
  const current = new EventSource('/api/v1/sse');
  source = current;
  current.onmessage = ({ data }) => {
    if (source !== current) return;
    try {
      if (JSON.parse(data).type === 'connected') connected = true;
    } catch { return; }
    for (const port of ports) port.postMessage(data);
  };
  current.onerror = () => {
    if (source !== current) return;
    current.close();
    source = undefined;
    connected = false;
    retry = setTimeout(connect, 3000);
  };
}

self.onconnect = ({ ports: [port] }) => {
  if (typeof EventSource !== 'function') {
    port.postMessage({ type: 'unsupported' });
    port.close();
    return;
  }
  ports.add(port);
  port.onmessage = ({ data }) => { if (data === 'unsubscribe') disconnect(port); };
  port.addEventListener('close', () => disconnect(port));
  port.postMessage({ type: 'ready' });
  if (connected) port.postMessage('{"type":"connected"}');
  if (retry === undefined) connect();
};
