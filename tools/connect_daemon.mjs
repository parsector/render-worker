import { once } from 'node:events';
import { connect } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

// A child can be descheduled between bind (path visible) and listen.
// Only retry connection setup. The first RPC must succeed on this socket.
export async function connectDaemon(path) {
  const deadline = Date.now() + 4000;
  for (;;) {
    const client = connect(path);
    try {
      await once(client, 'connect');
      return client;
    } catch (error) {
      client.destroy();
      if (!['ENOENT', 'ECONNREFUSED'].includes(error.code) || Date.now() >= deadline) throw error;
      await delay(20);
    }
  }
}
