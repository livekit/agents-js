// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { WebSocket } from 'ws';

// A connection that answers none of these pings in a row is lost, which takes 6 to 8 seconds.
const PING_INTERVAL_MS = 2000;
const MAX_UNANSWERED_PINGS = 3;

/**
 * Terminates `ws` when its peer is gone without a close, for example after a network change.
 * Nothing else shows that: `send()` keeps buffering and no event is emitted. `ws` then emits
 * `close`, as for any other connection that is lost. The heartbeat ends with the connection.
 */
export function startWebSocketHeartbeat(ws: WebSocket): void {
  if (ws.readyState === WebSocket.CLOSED) return;

  let unanswered = 0;
  for (const event of ['message', 'ping', 'pong']) ws.on(event, () => (unanswered = 0));

  const heartbeat = setInterval(() => {
    if (unanswered >= MAX_UNANSWERED_PINGS) {
      ws.terminate();
    } else if (ws.readyState === WebSocket.OPEN) {
      unanswered++;
      ws.ping();
    }
  }, PING_INTERVAL_MS);
  ws.once('close', () => clearInterval(heartbeat));
}
