import { expect } from 'vitest';
import { WebSocket } from 'ws';
import type { ServerMessage } from '../src/live/protocol.js';

type Of<Type> = Extract<ServerMessage, { type: Type }>;

/** A plain client of the protocol, which keeps everything that it gets. */
export async function connectLive(baseUrl: string, headers: Record<string, string> = {}) {
  const ws = new WebSocket(`${baseUrl.replace('http', 'ws')}/v1/live`, { headers });
  const got: ServerMessage[] = [];
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.on('close', (code, reason) => resolve({ code, reason: String(reason) }));
  });
  ws.on('message', (data) => got.push(JSON.parse(String(data))));
  await new Promise((resolve, reject) => ws.once('open', resolve).once('error', reject));
  ws.on('error', () => {});

  const send = (message: unknown) => ws.send(JSON.stringify(message));
  const all = <Type extends ServerMessage['type']>(type: Type) =>
    got.filter((message): message is Of<Type> => message.type === type);
  /** Waits until there are `count` messages of a type, and returns the last of them. */
  async function until<Type extends ServerMessage['type']>(type: Type, count = 1) {
    await expect
      .poll(() => all(type).length, { timeout: 15_000, interval: 5, message: type })
      .toBeGreaterThanOrEqual(count);
    return all(type)[count - 1] as Of<Type>;
  }
  return {
    ws,
    got,
    closed,
    send,
    all,
    until,
    async authenticate(token: string) {
      const count = all('authenticated').length + 1;
      send({ type: 'authenticate', token });
      return until('authenticated', count);
    },
    async open(roomId: string) {
      const count = all('opened').length + 1;
      send({ type: 'open', roomId });
      return until('opened', count);
    },
    /** Everything that was sent before this has arrived when it returns. */
    async settle() {
      const count = all('pong').length + 1;
      send({ type: 'ping' });
      await until('pong', count);
    },
  };
}
export type LiveClient = Awaited<ReturnType<typeof connectLive>>;
