import { stringify } from 'yaml';
import { z } from 'zod';
import { LIVE_PATH } from '../src/live/live.js';
import { CLOSE_CODES, clientMessages, serverMessages } from '../src/live/protocol.js';

type Json = Record<string, unknown>;

const DESCRIPTION = `Changes of open rooms and unread counts, as they happen. The guide explains how to use them:
https://github.com/roomtree-dev/roomtree/blob/main/docs/chat.md#live-messages

Every message is a JSON object with a \`type\`, in a text frame. Ignore a type or a field that you do
not know: later versions send more.

The service ends a connection with one of these codes. The reason is the name of the error.

${Object.entries(CLOSE_CODES)
  .map(([code, meaning]) => `- \`${code}\`: ${meaning}.`)
  .join('\n')}`;

/** Describes the live connection with the schemas that check and type its messages. */
export function asyncApi(): string {
  const schemas: Json = {};
  const messages: Json = {};
  const add = (types: Record<string, z.ZodType>, io: 'input' | 'output') => {
    for (const [name, type] of Object.entries(types)) {
      const text = JSON.stringify(z.toJSONSchema(type, { io }))
        .replaceAll('#/$defs/', '#/components/schemas/')
        // The format says the same.
        .replaceAll(/"format":"(uuid|date-time)","pattern":"(?:[^"\\]|\\.)*"/g, '"format":"$1"');
      const { $schema, $defs, description, ...payload } = JSON.parse(
        // Clients have to accept fields that come later.
        io === 'output' ? text.replaceAll(',"additionalProperties":false', '') : text,
      );
      Object.assign(schemas, $defs);
      messages[name] = { name, contentType: 'application/json', summary: description, payload };
    }
  };
  add(clientMessages, 'input');
  add(serverMessages, 'output');
  const channel = { $ref: '#/channels/live' };
  const ofChannel = (types: object) =>
    Object.keys(types).map((name) => ({ $ref: `#/channels/live/messages/${name}` }));
  const document = {
    asyncapi: '3.0.0',
    info: { title: 'Roomtree chat, live', version: '0.0.0', description: DESCRIPTION },
    defaultContentType: 'application/json',
    channels: {
      live: {
        address: LIVE_PATH,
        messages: Object.fromEntries(
          Object.keys(messages).map((name) => [name, { $ref: `#/components/messages/${name}` }]),
        ),
        bindings: { ws: { method: 'GET', bindingVersion: '0.1.0' } },
      },
    },
    operations: {
      fromClient: {
        action: 'receive',
        channel,
        summary: 'What a client sends',
        messages: ofChannel(clientMessages),
      },
      toClient: {
        action: 'send',
        channel,
        summary: 'What the service sends',
        messages: ofChannel(serverMessages),
      },
    },
    components: { messages, schemas },
  };
  return stringify(document, {
    lineWidth: 0,
    aliasDuplicateObjects: false,
    blockQuote: 'literal',
  });
}
