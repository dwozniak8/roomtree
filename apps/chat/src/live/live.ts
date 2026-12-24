import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import pLimit from 'p-limit';
import { type WebSocket, WebSocketServer } from 'ws';
import type { Databases } from '../messages.js';
import { createClients, payloadOf } from './clients.js';
import { type Connection, type Hub, handleConnection } from './connection.js';
import { createCounts } from './counts.js';
import { createDelivery } from './delivery.js';
import { type Notice, subscribe } from './notices.js';
import { createFailureLog, LIVE, type LiveOptions } from './options.js';

type App = Parameters<FastifyPluginAsyncZod>[0];

export const LIVE_PATH = '/v1/live';

/** Adds the live connections of chat to its server. They end when the server closes. */
export function addLive(app: App, dbs: Databases, changed: Partial<LiveOptions> = {}): void {
  const options = { ...LIVE, ...changed };
  const onFailure = createFailureLog(app.log);
  const clients = createClients();
  const context = { dbs, clients, options, onFailure };
  const [delivery, counts] = [createDelivery(context), createCounts(context)];
  const checkToken = pLimit(options.tokensAtOnce);
  const connections = new Map<WebSocket, Connection>();
  /** Those without a first message, the oldest first. */
  const silent = new Set<Connection>();
  const server = new WebSocketServer({
    ...{ noServer: true, clientTracking: false, perMessageDeflate: false, autoPong: false },
    maxPayload: options.maxMessageBytes,
    // Its types do not know this option yet.
    ...({ closeTimeout: options.closeMs } as object),
  });

  function accept(ws: WebSocket): void {
    const isFull = connections.size >= options.maxConnections;
    const hub: Hub = {
      ...{ options, onFailure, waiting },
      identify: (token) => checkToken(() => app.identify(token)),
      hasPlace: (userId) => clients.ofPerson(userId).length < options.maxPerPerson,
      onFirstMessage: () => silent.delete(connection),
      onAuthenticated: clients.add,
      onEnd(client, code) {
        app.log.info({ code }, 'live_connection_ended');
        silent.delete(connection);
        if (!client) return;
        clients.remove(client);
        delivery.forget(client);
      },
      open: delivery.open,
      close: delivery.close,
    };
    const connection = handleConnection(ws, hub);
    connections.set(ws, connection);
    silent.add(connection);
    ws.once('close', () => connections.delete(ws));
    if (isFull) connection.end(1013, 'service_unavailable');
    const [oldest] = silent;
    if (silent.size > options.maxSilent) oldest?.end(1013, 'service_unavailable');
  }

  function onNotice(notice: Notice): void {
    if (notice.type === 'change') {
      const { roomId, spaceId, messageId, number } = notice;
      delivery.change(roomId, { messageId, number });
      counts.everyone(roomId, spaceId);
    } else if (notice.type === 'person') counts.person(notice.roomId, notice.userId);
    else if (notice.type === 'room.deleted') delivery.check(notice.roomId);
    else {
      for (const client of clients.ofPerson(notice.userId)) client.end(4403, 'user_deleted');
    }
  }

  const waiting = { bytes: 0 };
  let notices: ReturnType<typeof subscribe> | undefined;
  app.addHook('onReady', async () => {
    notices = subscribe(
      dbs.db,
      {
        onNotice,
        onStart() {
          const resync = payloadOf({ type: 'resync', roomId: null });
          for (const client of clients.all()) client.send(resync);
        },
        onError: (error) => onFailure(error, 'Lost the connection for notices'),
      },
      { probeMs: options.probeMs },
    );
  });
  app.acceptUpgrades(LIVE_PATH, (request, socket, head) =>
    server.handleUpgrade(request, socket, head, accept),
  );
  app.addHook('preClose', async () => {
    const ends = [...connections.keys()].map(
      (ws) => new Promise((resolve) => ws.once('close', resolve)),
    );
    for (const connection of connections.values()) connection.end(1012, 'restarting');
    const timer = setTimeout(() => {
      for (const ws of connections.keys()) ws.terminate();
    }, options.stopMs);
    await Promise.all(ends);
    clearTimeout(timer);
  });
  app.addHook('onClose', async () => {
    await Promise.all([notices?.close(), delivery.stop(), counts.stop()]);
  });
}
