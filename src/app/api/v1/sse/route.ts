import { addSseWriter } from '@/lib/sse';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(request: Request) {
  const encoder = new TextEncoder();
  const { signal } = request;
  let cleanup: (() => void) | undefined;

  const stream = new ReadableStream({
    start(controller) {
      if (signal.aborted) {
        controller.close();
        return;
      }

      controller.enqueue(encoder.encode('data: {"type":"connected"}\n\n'));
      const remove = addSseWriter((event) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      });

      const heartbeat = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(': heartbeat\n\n'));
        } catch {
          cleanup?.();
        }
      }, 30000);

      function onAbort() {
        cleanup?.();
        controller.close();
      }

      // Both request abort and stream cancellation release the same resources.
      cleanup = () => {
        cleanup = undefined;
        signal.removeEventListener('abort', onAbort);
        clearInterval(heartbeat);
        remove();
      };
      signal.addEventListener('abort', onAbort, { once: true });
    },
    cancel() {
      cleanup?.();
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}
