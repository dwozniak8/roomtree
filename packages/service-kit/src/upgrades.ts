import { randomUUID } from 'node:crypto';
import { type IncomingMessage, STATUS_CODES } from 'node:http';
import type { Duplex } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { type ErrorCode, problemOf } from './errors.js';

export type OnUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => void;

declare module 'fastify' {
  interface FastifyInstance {
    /**
     * Hands over the connections that a client upgrades at this path, for example to a WebSocket.
     * A browser must come from one of `CORS_ORIGINS`. The handler has to end its connections when
     * the service closes.
     */
    acceptUpgrades(path: string, onUpgrade: OnUpgrade): void;
  }
}

const pathOf = ({ url = '' }: IncomingMessage) => url.split('?', 1)[0] ?? '';

/**
 * Upgrades belong to one path. An `Upgrade` header on another request must change nothing: some
 * clients offer HTTP/2 in this way with every request.
 */
export function createUpgrades(corsOrigins: string[]) {
  const handlers = new Map<string, OnUpgrade>();
  return {
    /** For the option of Node.js that decides whether a request is an upgrade. */
    isUpgrade: (request: IncomingMessage) =>
      handlers.has(pathOf(request)) && request.headers.upgrade?.toLowerCase() === 'websocket',
    addTo(app: FastifyInstance): void {
      const listener = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
        socket.on('error', () => socket.destroy());
        const handler = handlers.get(pathOf(request));
        const { origin } = request.headers;
        // Without the option, which Node.js has since 24.9, every upgrade arrives here.
        if (!handler) refuse(socket, 'bad_request');
        else if (origin !== undefined && !corsOrigins.includes(origin)) {
          refuse(socket, 'origin_not_allowed');
        } else handler(request, socket, head);
      };
      app.decorate('acceptUpgrades', (path: string, handler: OnUpgrade) => {
        // Older versions of Node.js treat every upgrade differently as soon as there is a listener.
        if (!handlers.size) app.server.on('upgrade', listener);
        handlers.set(path, handler);
      });
      app.addHook('preClose', async () => handlers.clear());
    },
  };
}

function refuse(socket: Duplex, code: ErrorCode): void {
  const problem = problemOf(code, randomUUID());
  const body = JSON.stringify(problem);
  const head = [
    `HTTP/1.1 ${problem.status} ${STATUS_CODES[problem.status]}`,
    'content-type: application/problem+json',
    `content-length: ${Buffer.byteLength(body)}`,
    'connection: close',
  ];
  socket.end(`${head.join('\r\n')}\r\n\r\n${body}`, () => socket.destroy());
}
