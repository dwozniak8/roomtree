import { Readable } from 'node:stream';
import type { Actor, Database } from '@roomtree/core';
import {
  acceptRawBody,
  CONTENT_HEADERS,
  contentDisposition,
  type FastifyReply,
  type FastifyRequest,
  HttpError,
  idsQuery,
  metadata,
  noContent,
  pageOf,
  pageQuery,
  roomParams,
} from '@roomtree/service-kit';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Connected } from './connect.js';
import {
  createFile,
  deleteFile,
  type File,
  findFile,
  getFile,
  getFiles,
  getLinkedFile,
  getStoredFile,
  getUsage,
  listFiles,
  type StoredFile,
  updateFile,
} from './files.js';
import {
  createFolder,
  deleteFolder,
  type Folder,
  listFolders,
  MAX_DEPTH,
  updateFolder,
} from './folders.js';
import { LINK_LIFETIME_MS, type LinkClaims, type Links } from './links.js';
import { displayedType, matchesTag, parseRange } from './serving.js';
import { uploadContent } from './uploads.js';

/** Of a file or a folder. */
const entryName = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[^/\\\p{Cc}]+$/u, 'Must not contain /, \\ or control characters')
  .refine((name) => name !== '.' && name !== '..', 'Must not be . or ..');

const fileSchema = z
  .object({
    id: z.uuid(),
    roomId: z.uuid(),
    folderId: z.uuid().nullable().describe('Null at the top of the room'),
    uploaderId: z.string().nullable().describe('Null for a file of the server key'),
    name: z.string(),
    contentType: z.string().describe('What the uploader claims; it is not checked'),
    size: z.int().describe('In bytes'),
    sha256: z
      .string()
      .nullable()
      .describe('Checksum of the content; before the upload, the announced one'),
    metadata,
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    uploadedAt: z.iso.datetime().nullable().describe('Null while the content is missing'),
    links: z
      .object({
        download: z.string().describe('Saves the file under its name'),
        inline: z
          .string()
          .nullable()
          .describe('Displays the file; null for a type that is not safe to display'),
        expiresAt: z.iso.datetime(),
      })
      .nullable()
      .describe('Addresses of the content that work without a token; null without content'),
  })
  .meta({ id: 'File' });

const folderSchema = z
  .object({
    id: z.uuid(),
    roomId: z.uuid(),
    parentId: z.uuid().nullable().describe('Null at the top of the room'),
    name: z.string(),
    createdBy: z.string().nullable().describe('Null for a folder of the server key'),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .meta({ id: 'Folder' });

const newFolder = z.strictObject({
  name: entryName,
  parentId: z.uuid().nullable().optional().describe('Null or missing for the top of the room'),
});

const folderPatch = z
  .strictObject({
    name: entryName.optional(),
    parentId: z.uuid().nullable().optional().describe('Null moves it to the top of the room'),
  })
  .refine((body) => Object.keys(body).length, 'Send at least one field');

const newFile = z.strictObject({
  name: entryName,
  folderId: z.uuid().nullable().optional().describe('Null or missing for the top of the room'),
  folderPath: z
    .array(entryName)
    .max(MAX_DEPTH)
    .optional()
    .describe('Names of folders below `folderId`; missing ones are created'),
  size: z.int().min(0).describe('In bytes'),
  contentType: z
    .string()
    .max(255)
    .regex(/^[\w!#$&^.+-]+\/[\w!#$&^.+-]+( *;[\x20-\x7e]*)?$/, 'Must be a type such as image/png')
    .default('application/octet-stream'),
  sha256: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, 'Must be 64 hexadecimal characters')
    .toLowerCase()
    .optional()
    .describe('If given, other content is refused'),
  metadata: metadata.optional(),
});

const patchBody = z
  .strictObject({
    name: entryName.optional(),
    folderId: z.uuid().nullable().optional().describe('Null moves it to the top of the room'),
    metadata: metadata.optional().describe('Replaces the stored object'),
  })
  .refine((body) => Object.keys(body).length, 'Send at least one field');

const listQuery = z.strictObject({ limit: pageQuery.shape.limit, cursor: z.uuid().optional() });

const filesQuery = listQuery.extend({
  folderId: z
    .union([z.uuid(), z.literal('root')])
    .optional()
    .describe('Only the files directly in this folder, or with `root` at the top of the room'),
});

const contentResponse = {
  description: 'The content, or the requested range of it',
  content: { 'application/octet-stream': { schema: z.any() } },
};

function toBody(file: File, actor: Actor, links: Links): z.infer<typeof fileSchema> {
  const { id, roomId, folderId, uploaderId, name, contentType, size, sha256, metadata } = file;
  return {
    ...{ id, roomId, folderId, uploaderId, name, contentType, size, sha256, metadata },
    createdAt: file.createdAt.toISOString(),
    updatedAt: file.updatedAt.toISOString(),
    uploadedAt: file.uploadedAt?.toISOString() ?? null,
    links: file.uploadedAt && linksOf(file, actor, links),
  };
}

function toFolderBody(folder: Folder): z.infer<typeof folderSchema> {
  return {
    ...folder,
    createdAt: folder.createdAt.toISOString(),
    updatedAt: folder.updatedAt.toISOString(),
  };
}

function linksOf(file: File, actor: Actor, links: Links) {
  const userId = actor.kind === 'user' ? actor.userId : null;
  const expiresAt = new Date(Math.floor((Date.now() + LINK_LIFETIME_MS) / 1000) * 1000);
  const link = (kind: 'download' | 'inline') =>
    links.sign({ fileId: file.id, userId, kind, expiresAt });
  return {
    download: link('download'),
    inline: displayedType(file.contentType) && link('inline'),
    expiresAt: expiresAt.toISOString(),
  };
}

export function driveRoutes(
  core: Database,
  db: Database,
  connected: Connected,
  options: { idleMs?: number | undefined } = {},
): FastifyPluginAsyncZod {
  const drive = { core, db, ...connected };
  const { links, storage } = connected;

  /** Answers with the content, or the part of it that the request asks for. */
  async function sendContent(
    file: StoredFile,
    request: FastifyRequest,
    reply: FastifyReply,
    { type, kind: wanted }: { type: string | null; kind: LinkClaims['kind'] },
  ): Promise<FastifyReply> {
    const etag = `"${file.sha256}"`;
    const kind = wanted === 'inline' && type ? 'inline' : 'attachment';
    // The browser keeps the content, but asks first, so that losing access takes effect.
    const caching = { etag, 'cache-control': 'private, no-cache' };
    const { headers } = request;
    if (matchesTag(headers['if-none-match'], etag)) {
      return reply.code(304).headers(caching).send();
    }

    const condition = headers['if-range'];
    const applies = condition === undefined || condition === etag;
    const range = applies ? parseRange(headers.range, file.size) : undefined;
    if (range === 'invalid') {
      reply.header('content-range', `bytes */${file.size}`);
      throw new HttpError('invalid_range');
    }
    const describe = () =>
      reply.code(range ? 206 : 200).headers({
        'content-type': type ?? 'application/octet-stream',
        'content-length': range ? range.end - range.start + 1 : file.size,
        'content-disposition': contentDisposition(kind, file.name),
        'accept-ranges': 'bytes',
        ...(range && { 'content-range': `bytes ${range.start}-${range.end}/${file.size}` }),
        ...caching,
      });
    if (request.method === 'HEAD') return describe().send(Readable.from([]));

    // Stops asking the storage when the client leaves before the answer.
    const controller = new AbortController();
    const onClose = () => controller.abort();
    reply.raw.once('close', onClose);
    let body: Readable | null;
    try {
      body = await storage.get(file.objectId, range, controller.signal);
    } catch (error) {
      // Nobody is left to answer, and nothing went wrong.
      if (controller.signal.aborted) return reply.hijack();
      throw error;
    } finally {
      reply.raw.off('close', onClose);
    }
    if (!body) {
      // It may have been deleted since it was looked up above.
      if (!(await findFile(db, file.id))) throw new HttpError('file_not_found');
      request.log.error({ fileId: file.id }, 'content_missing');
      throw new HttpError('content_missing');
    }
    return describe().send(body);
  }

  return async (app) => {
    app.get(
      '/v1/rooms/:id/files',
      {
        config: { access: 'any' },
        schema: {
          operationId: 'listFiles',
          summary: 'Uploaded files of a room, newest first',
          params: roomParams,
          querystring: filesQuery,
          response: { 200: pageOf(fileSchema) },
        },
      },
      async ({ actor, params, query }) => {
        const { items, nextCursor } = await listFiles(drive, actor, params.id, {
          ...query,
          folderId: query.folderId === 'root' ? null : query.folderId,
        });
        return { items: items.map((file) => toBody(file, actor, links)), nextCursor };
      },
    );

    app.post(
      '/v1/rooms/:id/files',
      {
        config: { access: 'any' },
        schema: {
          operationId: 'createFile',
          summary: 'Announce a file, whose content follows in a second request',
          params: roomParams,
          body: newFile,
          response: { 201: fileSchema },
        },
      },
      async ({ actor, params, body }, reply) => {
        const file = await createFile(drive, actor, params.id, body);
        return reply.code(201).send(toBody(file, actor, links));
      },
    );

    app.get(
      '/v1/files',
      {
        config: { access: 'any' },
        schema: {
          operationId: 'getFiles',
          summary: 'Files by ID, without those that are missing or not accessible',
          querystring: idsQuery,
          response: { 200: z.object({ items: z.array(fileSchema) }) },
        },
      },
      async ({ actor, query }) => {
        const found = await getFiles(drive, actor, query.ids.split(','));
        return { items: found.map((file) => toBody(file, actor, links)) };
      },
    );

    app.get(
      '/v1/files/:id',
      {
        config: { access: 'any' },
        schema: {
          operationId: 'getFile',
          summary: 'One file',
          params: roomParams,
          response: { 200: fileSchema },
        },
      },
      async ({ actor, params }) => toBody(await getFile(drive, actor, params.id), actor, links),
    );

    app.patch(
      '/v1/files/:id',
      {
        config: { access: 'any' },
        schema: {
          operationId: 'updateFile',
          summary: 'Rename a file, move it to another folder, or replace its metadata',
          params: roomParams,
          body: patchBody,
          response: { 200: fileSchema },
        },
      },
      async ({ actor, params, body }) =>
        toBody(await updateFile(drive, actor, params.id, body), actor, links),
    );

    app.delete(
      '/v1/files/:id',
      {
        config: { access: 'any' },
        schema: {
          operationId: 'deleteFile',
          summary: 'Delete a file for good',
          params: roomParams,
          response: { 204: noContent },
        },
      },
      async ({ actor, params }, reply) => {
        await deleteFile(drive, actor, params.id);
        return reply.code(204).send();
      },
    );

    app.get(
      '/v1/rooms/:id/folders',
      {
        config: { access: 'any' },
        schema: {
          operationId: 'listFolders',
          summary: 'Folders of a room at every level, oldest first',
          params: roomParams,
          querystring: listQuery,
          response: { 200: pageOf(folderSchema) },
        },
      },
      async ({ actor, params, query }) => {
        const { items, nextCursor } = await listFolders(drive, actor, params.id, query);
        return { items: items.map(toFolderBody), nextCursor };
      },
    );

    app.post(
      '/v1/rooms/:id/folders',
      {
        config: { access: 'any' },
        schema: {
          operationId: 'createFolder',
          summary: 'Create a folder',
          params: roomParams,
          body: newFolder,
          response: { 201: folderSchema },
        },
      },
      async ({ actor, params, body }, reply) =>
        reply.code(201).send(toFolderBody(await createFolder(drive, actor, params.id, body))),
    );

    app.patch(
      '/v1/folders/:id',
      {
        config: { access: 'any' },
        schema: {
          operationId: 'updateFolder',
          summary: 'Rename a folder or move it within its room',
          params: roomParams,
          body: folderPatch,
          response: { 200: folderSchema },
        },
      },
      async ({ actor, params, body }) =>
        toFolderBody(await updateFolder(drive, actor, params.id, body)),
    );

    app.delete(
      '/v1/folders/:id',
      {
        config: { access: 'any' },
        schema: {
          operationId: 'deleteFolder',
          summary: 'Delete a folder for good, with everything in it',
          params: roomParams,
          response: { 204: noContent },
        },
      },
      async ({ actor, params }, reply) => {
        await deleteFolder(drive, actor, params.id);
        return reply.code(204).send();
      },
    );

    app.get(
      '/v1/spaces/:id/usage',
      {
        config: { access: 'server' },
        schema: {
          operationId: 'getUsage',
          summary: 'Storage used by the files of a space, with those being uploaded',
          params: roomParams,
          response: {
            200: z.object({
              usedBytes: z.int(),
              maxBytes: z.int().nullable().describe('Null without a limit'),
            }),
          },
        },
      },
      ({ actor, params }) => getUsage(drive, actor, params.id),
    );

    const uploads: FastifyPluginAsyncZod = async (raw) => {
      acceptRawBody(raw);
      raw.put(
        '/v1/files/:id/content',
        {
          config: { access: 'any' },
          schema: {
            operationId: 'uploadContent',
            summary: 'Send the content of an announced file as the raw body',
            params: roomParams,
            response: { 200: fileSchema },
          },
        },
        async ({ actor, params, raw: request }, reply) => {
          try {
            const file = await uploadContent(drive, actor, params.id, request, options);
            return toBody(file, actor, links);
          } catch (error) {
            // Without this, the rest of a body that is too long would still be read.
            if (error instanceof HttpError && error.code === 'size_mismatch') {
              reply.header('connection', 'close');
            }
            throw error;
          }
        },
      );
    };
    await app.register(uploads);

    app.get(
      '/v1/files/:id/content',
      {
        config: { access: 'any' },
        schema: {
          operationId: 'downloadContent',
          summary: 'The content of a file, always as a download',
          description:
            'For programs that have a token. In a page, use the addresses in `links`, which also work in `<img>` and `<a>`.',
          params: roomParams,
          response: { 200: contentResponse, 206: contentResponse, 304: noContent },
        },
      },
      async (request, reply) => {
        reply.headers(CONTENT_HEADERS);
        const file = await getStoredFile(drive, request.actor, request.params.id);
        return sendContent(file, request, reply, { type: null, kind: 'download' });
      },
    );

    app.get(
      '/v1/content/:link',
      {
        config: { access: 'public' },
        schema: {
          operationId: 'getContent',
          summary: 'The content of a file, for the address in its links',
          params: z.object({ link: z.string() }),
          response: { 200: contentResponse, 206: contentResponse, 304: noContent },
        },
      },
      async (request, reply) => {
        // First, so that errors have them too.
        reply.headers(CONTENT_HEADERS);
        const claims = links.verify(request.params.link);
        if (!claims) throw new HttpError('invalid_link');
        const file = await getLinkedFile(drive, claims);
        return sendContent(file, request, reply, {
          type: displayedType(file.contentType),
          kind: claims.kind,
        });
      },
    );
  };
}
