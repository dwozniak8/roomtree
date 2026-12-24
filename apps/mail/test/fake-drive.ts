import { once } from 'node:events';
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
  request as send,
} from 'node:http';
import type { AddressInfo } from 'node:net';

export interface DriveRequest {
  method: string;
  /** With the query. */
  url: string;
  headers: IncomingHttpHeaders;
}

/** Answers a request itself and returns true, or leaves it to the real drive. */
export type DriveBehaviour = (
  request: DriveRequest,
  response: ServerResponse,
  forward: (change?: (answer: IncomingMessage) => void) => void,
) => boolean | undefined;

export type FakeDrive = Awaited<ReturnType<typeof fakeDrive>>;

/** Stands between mail and a real drive. It can do what a real one never would. */
export async function fakeDrive(origin: string) {
  const state = {
    behaviour: (() => false) as DriveBehaviour,
    requests: [] as DriveRequest[],
  };
  const server = createServer((incoming, response) => {
    const { method = '', url = '', headers } = incoming;
    const request = { method, url, headers };
    state.requests.push(request);
    /** `change` replaces what happens with the answer. */
    const forward = (change?: (answer: IncomingMessage) => void) => {
      const outgoing = send(origin + url, { method, headers }, (answer) => {
        if (change) return change(answer);
        response.writeHead(answer.statusCode ?? 500, answer.headers);
        answer.on('error', () => response.destroy()).pipe(response);
      });
      outgoing.on('error', () => response.destroy());
      // Drive may answer before it has the whole body, and does not read the rest then.
      const stop = () => incoming.complete || outgoing.destroy();
      incoming.on('close', stop);
      response.on('close', stop);
      incoming.pipe(outgoing);
    };
    if (!state.behaviour(request, response, forward)) forward();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    state,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: async () => {
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    },
  };
}
