import type { Database } from '@roomtree/core';
import {
  CONTENT_HEADERS,
  contentDisposition,
  identityOf,
  idsQuery,
  name,
  noContent,
  pageOf,
  pageQuery,
  roomParams,
  userId,
} from '@roomtree/service-kit';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Connected } from './connect.js';
import {
  createMailbox,
  deleteMailbox,
  listMailboxes,
  type Mailbox,
  openMailbox,
  openMailboxes,
  reopenMailbox,
  updateMailbox,
} from './mailboxes.js';
import { findMessages, getAttachment, getMessage, listFolders, listMessages } from './messages.js';

/** Goes into a command for the mail server, which knows no control characters. */
const commandText = (maximum: number) =>
  z
    .string()
    .min(1)
    .max(maximum)
    .regex(/^[^\p{Cc}\p{Cs}]+$/u, 'Must not contain control characters');
const flag = z.enum(['true', 'false']).transform((value) => value === 'true');

const mailboxSchema = z
  .object({
    id: z.uuid(),
    spaceId: z.uuid(),
    userId: z.string().nullable().describe('The only person who can open it, or null'),
    roomId: z.uuid().nullable().describe('Everyone who can read this room can open it, or null'),
    address: z.string(),
    name: z.string().nullable(),
    username: z.string().optional().describe('Only for the server key'),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .meta({ id: 'Mailbox' });

const password = commandText(1000);
const username = commandText(320);

const newMailbox = z
  .strictObject({
    spaceId: z.uuid(),
    userId: userId.optional().describe('For the mailbox of a person'),
    roomId: z.uuid().optional().describe('For a shared mailbox'),
    address: z.email().max(320),
    password: password.describe('Of the mailbox on the mail server'),
    username: username.optional().describe('The address by default'),
    name: name.optional(),
  })
  .refine((body) => (body.userId === undefined) !== (body.roomId === undefined), {
    error: 'Send either userId or roomId',
    path: ['userId'],
  });

const mailboxPatch = z
  .strictObject({
    password: password.optional(),
    username: username.optional(),
    name: name.nullable().optional(),
  })
  .refine((body) => Object.keys(body).length, 'Send at least one field');

const mailboxesQuery = pageQuery.extend({
  cursor: z.uuid().optional(),
  userId: userId.optional().describe('Only mailboxes of this person'),
  roomId: z.uuid().optional().describe('Only mailboxes of this room'),
});

const folderSchema = z
  .object({
    path: z.string().describe('For `folder` in other requests'),
    name: z.string(),
    role: z.enum(['inbox', 'sent', 'trash', 'junk', 'archive']).nullable(),
    unread: z.int(),
    total: z.int(),
  })
  .meta({ id: 'MailFolder' });

const address = z
  .object({
    name: z.string().describe('What the sender claims; it is not checked'),
    address: z.string().describe('Empty when the message has no usable one'),
  })
  .meta({ id: 'MailAddress' });
const people = z.array(address).max(100).describe('At most the first 100; see `incomplete`');

const summaryFields = {
  id: z.string().describe('Changes when the message is moved'),
  mailboxId: z.uuid(),
  folder: z.string(),
  reference: z
    .string()
    .nullable()
    .describe('Stays the same when the message is moved; null without a usable `Message-ID`'),
  subject: z.string(),
  from: people,
  to: people,
  date: z.iso.datetime().nullable().describe('What the sender claims'),
  receivedAt: z.iso.datetime().nullable().describe('When the mail server got it'),
  size: z.int().describe('In bytes, with attachments'),
  read: z.boolean(),
  flagged: z.boolean(),
  answered: z.boolean(),
  incomplete: z
    .array(z.enum(['subject', 'from', 'replyTo', 'to', 'cc', 'bcc']))
    .describe(
      'Fields that are longer than what is returned, or may be. At most 100 people are returned for each, and fewer if their names and addresses have more than 10000 characters; at most 255 characters of a name and 1000 of the subject; and only what is in the first 64 KB of the header',
    ),
};
const summarySchema = z.object(summaryFields).meta({ id: 'MailMessageSummary' });

const attachmentSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    type: z.string().describe('What the sender claims; it is not checked'),
    size: z.int().describe('In bytes, approximately'),
    contentId: z.string().nullable().describe('What `cid:` addresses in `html` refer to'),
  })
  .meta({ id: 'MailAttachment' });

const messageSchema = z
  .object({
    ...summaryFields,
    cc: people,
    bcc: people,
    replyTo: people,
    text: z.string().nullable(),
    html: z
      .string()
      .nullable()
      .describe('Cleaned, but still from a stranger: display it only in a sandboxed `iframe`'),
    hasRemoteImages: z
      .boolean()
      .describe(
        'Whether `html` had an `<img src>` from the internet. Other ways to load an image, such as CSS backgrounds, `srcset` and video posters, are always removed and not counted',
      ),
    attachments: z.array(attachmentSchema),
  })
  .meta({ id: 'MailMessage' });

const messagesQuery = z
  .strictObject({
    folder: commandText(1000).describe('`path` of a folder'),
    q: commandText(200).optional().describe('Text anywhere in the message'),
    from: commandText(200).optional().describe('Part of the name or address of the sender'),
    since: z.iso.date().optional().describe('Received on this day or later'),
    before: z.iso.date().optional().describe('Received before this day'),
    unread: flag.optional().describe('Only unread messages, or with `false` only read ones'),
  })
  .extend({ limit: pageQuery.shape.limit, cursor: z.string().min(1).max(2000).optional() });

const messageParams = roomParams.extend({ messageId: z.string() });

function toBody(
  { password: _, username, ...mailbox }: Mailbox,
  forServer: boolean,
): z.infer<typeof mailboxSchema> {
  return {
    ...mailbox,
    ...(forServer && { username }),
    createdAt: mailbox.createdAt.toISOString(),
    updatedAt: mailbox.updatedAt.toISOString(),
  };
}

export function mailRoutes(
  core: Database,
  db: Database,
  connected: Connected,
): FastifyPluginAsyncZod {
  const mail = { core, db, ...connected };
  return async (app) => {
    app.addHook('onClose', async () => {
      await Promise.all([connected.imap.close(), connected.reader.close()]);
    });

    app.get(
      '/v1/mailboxes',
      {
        config: { access: 'any' },
        schema: {
          operationId: 'listMailboxes',
          summary: 'Mailboxes that the person can open; with the server key, all of them',
          querystring: mailboxesQuery,
          response: { 200: pageOf(mailboxSchema) },
        },
      },
      async ({ actor, query }) => {
        const { items, nextCursor } = await listMailboxes(mail, actor, query);
        const forServer = actor.kind === 'server';
        return { items: items.map((mailbox) => toBody(mailbox, forServer)), nextCursor };
      },
    );

    app.post(
      '/v1/mailboxes',
      {
        config: { access: 'server' },
        schema: {
          operationId: 'createMailbox',
          summary: 'Assign a mailbox of the mail server to a person or a room',
          body: newMailbox,
          response: { 201: mailboxSchema },
        },
      },
      async ({ body }, reply) =>
        reply.code(201).send(toBody(await createMailbox(mail, body), true)),
    );

    app.patch(
      '/v1/mailboxes/:id',
      {
        config: { access: 'server' },
        schema: {
          operationId: 'updateMailbox',
          summary: 'Change the stored password, the username or the name of a mailbox',
          params: roomParams,
          body: mailboxPatch,
          response: { 200: mailboxSchema },
        },
      },
      async ({ params, body }) => toBody(await updateMailbox(mail, params.id, body), true),
    );

    app.delete(
      '/v1/mailboxes/:id',
      {
        config: { access: 'server' },
        schema: {
          operationId: 'deleteMailbox',
          summary: 'Remove a mailbox from Roomtree; its mail stays on the mail server',
          params: roomParams,
          response: { 204: noContent },
        },
      },
      async ({ params }, reply) => {
        await deleteMailbox(mail, params.id);
        return reply.code(204).send();
      },
    );

    app.get(
      '/v1/mailboxes/:id/folders',
      {
        config: { access: 'user' },
        schema: {
          operationId: 'listMailFolders',
          summary: 'Folders of a mailbox',
          params: roomParams,
          response: { 200: z.object({ items: z.array(folderSchema) }) },
        },
      },
      async (request) => {
        const { actor } = identityOf(request);
        const mailbox = await openMailbox(mail, actor, request.params.id);
        return { items: await listFolders(mail, mailbox) };
      },
    );

    app.get(
      '/v1/mailboxes/:id/messages',
      {
        config: { access: 'user' },
        schema: {
          operationId: 'listMailMessages',
          summary: 'Messages of a folder without their text, latest first',
          params: roomParams,
          querystring: messagesQuery,
          response: { 200: pageOf(summarySchema) },
        },
      },
      async (request) => {
        const { actor } = identityOf(request);
        const mailbox = await openMailbox(mail, actor, request.params.id);
        return listMessages(mail, mailbox, request.query);
      },
    );

    app.get(
      '/v1/mailboxes/:id/messages/:messageId',
      {
        config: { access: 'user' },
        schema: {
          operationId: 'getMailMessage',
          summary: 'One message, which stays unread',
          params: messageParams,
          querystring: z.strictObject({
            remoteImages: flag
              .default(false)
              .describe('Keeps images from the internet, which tell the sender about the reader'),
          }),
          response: { 200: messageSchema },
        },
      },
      async (request) => {
        const { actor } = identityOf(request);
        const { id, messageId } = request.params;
        const mailbox = await openMailbox(mail, actor, id);
        return getMessage(mail, mailbox, messageId, request.query.remoteImages);
      },
    );

    app.get(
      '/v1/messages',
      {
        config: { access: 'user' },
        schema: {
          operationId: 'getMailMessages',
          summary: 'Messages by `reference` from any folder, without those that are missing',
          querystring: idsQuery,
          response: {
            200: z.object({
              items: z.array(summarySchema),
              unavailable: z
                .array(z.string())
                .describe(
                  'References that were not found while their mailbox, or a folder of it, cannot be read',
                ),
            }),
          },
        },
      },
      async (request) => {
        const { actor } = identityOf(request);
        const open = (ids: string[]) => openMailboxes(mail, actor, ids);
        return findMessages(mail, open, request.query.ids.split(','));
      },
    );

    app.get(
      '/v1/mailboxes/:id/messages/:messageId/attachments/:partId',
      {
        config: { access: 'user' },
        schema: {
          operationId: 'getMailAttachment',
          summary: 'The content of an attachment, always as a download',
          params: messageParams.extend({ partId: z.string() }),
          response: {
            200: {
              description: 'The content',
              content: { 'application/octet-stream': { schema: z.any() } },
            },
          },
        },
      },
      async (request, reply) => {
        // First, so that errors have them too.
        reply.headers(CONTENT_HEADERS);
        const { actor } = identityOf(request);
        const { id, messageId, partId } = request.params;
        const mailbox = await openMailbox(mail, actor, id);
        const { attachment, content } = await getAttachment(mail, mailbox, messageId, partId, () =>
          reopenMailbox(mail, actor, id),
        );
        return reply
          .headers({
            'content-type': 'application/octet-stream',
            'content-disposition': contentDisposition('attachment', attachment.name),
            'cache-control': 'private, no-store',
          })
          .send(content);
      },
    );
  };
}
