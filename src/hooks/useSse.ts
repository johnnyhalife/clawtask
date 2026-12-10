'use client';

import { useEffect, useRef } from 'react';
import { subscribeToSse } from '@/lib/browser-sse';
import type { SseEvent } from '@/types';

export function useSse(onEvent: (event: SseEvent) => void, onReconnect?: () => void) {
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;
  const onReconnectRef = useRef(onReconnect);
  onReconnectRef.current = onReconnect;

  useEffect(() => subscribeToSse({
    event: event => onEventRef.current(event),
    reconnect: () => onReconnectRef.current?.(),
  }), []);
}
