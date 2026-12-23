import type { WebSocket as WsSocket } from 'ws';
import type { EngineDb } from '../../ports/database.js';
import { trackPending } from './deliveryDrain.js';

export function bindSocketClose(db: EngineDb, ws: WsSocket, onClose: () => Promise<void>) {
  // Register before shutdown can start. A socket remains active until its
  // provider-offline writes finish, including closes already in progress.
  const closed = new Promise<void>(resolve => ws.once('close', () => resolve()));
  void trackPending(db, closed.then(onClose)).catch(() => {
    console.error('[node.teardown] socket cleanup failed');
  });
}

export function disconnectSockets(sockets: Iterable<WsSocket>): void {
  // WebSocketServer.close() stops upgrades but leaves existing peers
  // connected. Start the closing handshake before the bounded DB drain.
  for (const ws of sockets) {
    const timeout = setTimeout(() => ws.terminate(), 1000);
    timeout.unref();
    ws.once('close', () => clearTimeout(timeout));
    ws.close(1012, 'server restarting');
  }
}
