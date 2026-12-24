import { once } from 'node:events';
import { type AddressInfo, createServer, type Socket } from 'node:net';
import { createInterface } from 'node:readline';

export interface Command {
  tag: string;
  /** In upper case, such as `LOGIN` or `UID FETCH`. */
  name: string;
  line: string;
  send: (text: string) => void;
  socket: Socket;
}

/** Answers a command itself and returns true, or leaves it to the default answer. */
export type Behaviour = (command: Command) => boolean | undefined;

interface Options {
  /** Null for a server that never greets. */
  greeting?: string | null;
  behaviour?: Behaviour;
}

const CAPABILITY = 'IMAP4rev1 AUTH=PLAIN';

/** A mail server that does whatever a test needs, which a real one never would. */
export async function fakeServer({ greeting = 'Hello', behaviour = () => false }: Options = {}) {
  const lines: string[] = [];
  const sockets = new Set<Socket>();
  const state = { behaviour, connections: 0, mostAtOnce: 0, logins: [] as string[] };
  const server = createServer((socket) => {
    state.connections += 1;
    sockets.add(socket);
    state.mostAtOnce = Math.max(state.mostAtOnce, sockets.size);
    socket.on('close', () => sockets.delete(socket)).on('error', () => {});
    const send = (text: string) => void socket.write(`${text}\r\n`);
    if (greeting !== null) send(`* OK [CAPABILITY ${CAPABILITY}] ${greeting}`);
    let signingIn: string | undefined;
    const signIn = (tag: string, credentials: string) => {
      state.logins.push(Buffer.from(credentials, 'base64').toString().split('\0')[1] ?? '');
      send(`${tag} OK Done`);
    };
    const input = createInterface({ input: socket }).on('error', () => {});
    input.on('line', (line) => {
      lines.push(line);
      if (signingIn) {
        signIn(signingIn, line);
        signingIn = undefined;
        return;
      }
      const [tag = '', first = '', second = ''] = line.split(' ');
      const name = (first.toUpperCase() === 'UID' ? `UID ${second}` : first).toUpperCase();
      if (state.behaviour({ tag, name, line, send, socket })) return;
      if (name === 'AUTHENTICATE') {
        signingIn = tag;
        send('+ ');
        return;
      }
      if (name === 'CAPABILITY') send(`* CAPABILITY ${CAPABILITY}`);
      if (name === 'LIST') send('* LIST () "/" INBOX');
      if (name === 'SELECT' || name === 'EXAMINE') {
        send('* 1 EXISTS');
        send('* OK [UIDVALIDITY 1] ');
      }
      send(`${tag} OK Done`);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    host: '127.0.0.1',
    port: (server.address() as AddressInfo).port,
    /** Everything that clients have sent. */
    lines,
    state,
    open: () => sockets.size,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      server.close();
      await once(server, 'close');
    },
  };
}
