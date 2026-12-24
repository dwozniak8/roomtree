import { once } from 'node:events';
import { type AddressInfo, createServer, type Socket } from 'node:net';

/** `greeting` is the new connection, and `message` the end of the text of an email. */
export type Step = 'greeting' | 'EHLO' | 'AUTH' | 'MAIL' | 'RCPT' | 'DATA' | 'message' | 'QUIT';

export interface SmtpCommand {
  step: Step;
  line: string;
  send: (text: string) => void;
  socket: Socket;
}

/** Answers a command itself and returns true, or leaves it to the default answer. */
export type SmtpBehaviour = (command: SmtpCommand) => boolean | undefined;

export interface Received {
  /** The whole commands, with everything after the address. */
  from: string;
  to: string[];
  /** As it was on the way, without the dot at the end. Only for a server without a password. */
  text: string;
}

interface Options {
  behaviour?: SmtpBehaviour | undefined;
  extensions?: string[] | undefined;
}

/** A server for outgoing mail that does whatever a test needs, which a real one never would. */
export async function fakeSmtp({ behaviour = () => false, extensions = [] }: Options = {}) {
  const sockets = new Set<Socket>();
  const state = {
    behaviour,
    /** Changes to it count from the next connection on. */
    extensions: ['8BITMIME', 'AUTH PLAIN', ...extensions],
    /** Every message that arrived completely, whatever the server answered. */
    received: [] as Received[],
    /** Every command line. */
    lines: [] as string[],
    connections: 0,
    mostAtOnce: 0,
  };
  const server = createServer((socket) => {
    state.connections += 1;
    sockets.add(socket);
    state.mostAtOnce = Math.max(state.mostAtOnce, sockets.size);
    socket.setEncoding('latin1');
    socket.on('close', () => sockets.delete(socket)).on('error', () => {});
    const send = (text: string) => void socket.write(`${text}\r\n`);
    const answer = (step: Step, line: string, usual: string) => {
      if (!state.behaviour({ step, line, send, socket })) send(usual);
    };
    let mail = { from: '', to: [] as string[] };
    let input = '';
    let isText = false;
    const command = (line: string) => {
      state.lines.push(line);
      const step = line.split(' ')[0]?.toUpperCase() as Step;
      if (step === 'EHLO') {
        const lines = ['fake', ...state.extensions];
        const last = lines.length - 1;
        const text = lines.map((name, index) => `250${index === last ? ' ' : '-'}${name}`);
        answer(step, line, text.join('\r\n'));
      } else if (step === 'AUTH') answer(step, line, '235 2.7.0 Welcome');
      else if (step === 'MAIL') {
        mail = { from: line, to: [] };
        answer(step, line, '250 2.1.0 Ok');
      } else if (step === 'RCPT') {
        mail.to.push(line);
        answer(step, line, '250 2.1.5 Ok');
      } else if (step === 'DATA') {
        isText = true;
        const isAnswered = state.behaviour({
          step,
          line,
          send: (text) => {
            isText = text.startsWith('3');
            send(text);
          },
          socket,
        });
        if (!isAnswered) send('354 Go on');
      } else if (step === 'QUIT') answer(step, line, '221 Bye');
      else send('502 Unknown command');
    };
    socket.on('data', (chunk: string) => {
      input += chunk;
      for (;;) {
        // A message can also be empty.
        const isEmpty = isText && input.startsWith('.\r\n');
        const end = isText ? (isEmpty ? '.\r\n' : '\r\n.\r\n') : '\r\n';
        const index = input.indexOf(end);
        if (index < 0) return;
        const part = input.slice(0, index);
        input = input.slice(index + end.length);
        if (isText) {
          isText = false;
          state.received.push({ ...mail, text: part });
          answer('message', '', '250 2.0.0 Queued');
        } else command(part);
      }
    });
    answer('greeting', '', '220 fake ESMTP');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    host: '127.0.0.1',
    port: (server.address() as AddressInfo).port,
    state,
    open: () => sockets.size,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      server.close();
      await once(server, 'close');
    },
  };
}
