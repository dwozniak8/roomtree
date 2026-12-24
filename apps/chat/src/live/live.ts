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
  /** Those without an accepted token, with the silent ones and those that are about to end. */
  const strangers = new Set<Connection>();
  const ending = new Set<Connection>();
  /** How many places each person has. A connection has its place until it is gone. */
  const places = new Map<string, number>();
  let taken = 0;
  const server = new WebSocketServer({
    ...{ noServer: true, clientTracking: false, perMessageDeflate: false, autoPong: false },
    maxPayload: options.maxMessageBytes,
    // Its types do not know this option yet.
    ...({ closeTimeout: options.closeMs } as object),
  });

  function accept(ws: WebSocket): void {
    let owner: string | undefined;
    const hub: Hub = {
      ...{ options, onFailure, waiting },
      identify: (token) => checkToken(() => app.identify(token)),
      hasPlace: (userId) =>
        taken < options.maxConnections && (places.get(userId) ?? 0) < options.maxPerPerson,
      onFirstMessage: () => silent.delete(connection),
      onAuthenticated(client) {
        strangers.delete(connection);
        owner = client.userId;
        places.set(owner, (places.get(owner) ?? 0) + 1);
        taken += 1;
        clients.add(client);
      },
      onEnd(client, code) {
        app.log.info({ code }, 'live_connection_ended');
        silent.delete(connection);
        if (!client) {
          ending.add(connection);
          return;
        }
        clients.remove(client);
        delivery.forget(client);
      },
      open: delivery.open,
      close: delivery.close,
    };
    const connection = handleConnection(ws, hub);
    connections.set(ws, connection);
    silent.add(connection);
    strangers.add(connection);
    ws.once('close', () => {
      connections.delete(ws);
      strangers.delete(connection);
      ending.delete(connection);
      if (owner === undefined) return;
      const left = (places.get(owner) ?? 0) - 1;
      if (left) places.set(owner, left);
      else places.delete(owner);
      taken -= 1;
    });
    const [oldest] = silent;
    if (silent.size > options.maxSilent) oldest?.end(1013, 'service_unavailable');
    if (strangers.size <= options.maxStrangers) return;
    const [first] = ending;
    if (first && first !== connection) {
      strangers.delete(first);
      ending.delete(first);
      first.terminate();
    } else connection.end(1013, 'service_unavailable');
  }

  function onNotice(notice: Notice): void {
    if (notice.type === 'change') {
      const { roomId, spaceId, messageId, number } = notice;
      delivery.change(roomId, { messageId, number });
      counts.everyone(roomId, spaceId);
    } else if (notice.type === 'person') counts.person(notice.roomId, notice.userId);
    else if (notice.type === 'room.deleted') delivery.check(notice.roomId);
    else if (notice.type === 'user.deleted') {
      for (const client of clients.ofPerson(notice.userId)) client.end(4403, 'user_deleted');
    }
    // A later version can send others, while the replicas are updated one after another.
  }

  const waiting = { bytes: 0 };
  let notices: ReturnType<typeof subscribe> | undefined;
  app.addHook('onReady', async () => {
    notices = subscribe(
      dbs.db,
      {
        onNotice,
        onStart() {
          app.log.info('live_notices_started');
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
