import { attachment, metadata } from '@roomtree/service-kit';
import { z } from 'zod';
import type { Message } from './messages.js';

const attachmentSchema = z.object(attachment.shape).meta({ id: 'Attachment' });

export const messageSchema = z
  .object({
    id: z.uuid(),
    roomId: z.uuid(),
    number: z.int().describe('Orders the messages of a room'),
    changeNumber: z.int().describe('Number of the latest change'),
    authorId: z.string().nullable().describe('Null for a system message'),
    clientId: z.string().nullable(),
    text: z.string(),
    mentions: z.array(z.string()),
    metadata: metadata.nullable(),
    attachments: z
      .array(attachmentSchema)
      .describe('References to things in other services; they give no access'),
    threadId: z.uuid().nullable(),
    createdAt: z.iso.datetime(),
    editedAt: z.iso.datetime().nullable(),
    deletedAt: z.iso.datetime().nullable().describe('A deleted message has no content'),
  })
  .meta({ id: 'Message' });

export const unreadSchema = z
  .object({
    roomId: z.uuid(),
    unreadCount: z.int().describe('Counting stops at 100'),
    mentionCount: z.int().describe('Counting stops at 100'),
    lastNumber: z.int(),
  })
  .meta({ id: 'UnreadRoom' });

export function toBody(message: Message): z.infer<typeof messageSchema> {
  return {
    ...message,
    createdAt: message.createdAt.toISOString(),
    editedAt: message.editedAt?.toISOString() ?? null,
    deletedAt: message.deletedAt?.toISOString() ?? null,
  };
}
