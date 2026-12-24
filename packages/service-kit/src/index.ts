// For services, which do not depend on Fastify themselves.
export type { FastifyReply, FastifyRequest } from 'fastify';
export { authorizeAgain, authorizeThing, findReadable, hideRoom } from './access.js';
export { type AppOptions, createApp } from './app.js';
export { type Access, identityOf, tokenOf } from './auth.js';
export { type Config, loadConfig, StartupError } from './config.js';
export { CONTENT_HEADERS, contentDisposition } from './content.js';
export { ERRORS, type ErrorCode, HttpError } from './errors.js';
export { acceptRawBody } from './raw-body.js';
export {
  anyAttachments,
  attachment,
  attachments,
  idsQuery,
  metadata,
  name,
  noContent,
  normalizeAttachment,
  pageOf,
  pageQuery,
  roomParams,
  roomSchema,
  toRoomBody,
  userId,
} from './schemas.js';
export {
  type BackgroundTask,
  type OwnDatabase,
  type RunningService,
  runService,
  type ServiceOptions,
  startService,
} from './service.js';
