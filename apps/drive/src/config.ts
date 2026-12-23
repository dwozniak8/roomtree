import { z } from 'zod';

const MB = 1024 * 1024;
/** The most that S3 accepts in one `PutObject`. */
const MAX_OBJECT_BYTES = 5 * 1024 * MB;

const wholeNumber = (maximum: number) => {
  const message = `must be a whole number from 1 to ${maximum}`;
  return z.coerce.number(message).int(message).min(1, message).max(maximum, message);
};
const required = z.string('is required');

/** The variables that only drive has. Messages never include the value, because it may be a secret. */
export const driveVariables = z
  .object({
    S3_ENDPOINT: z.url({ protocol: /^https?$/, error: 'must be an http(s) URL' }).optional(),
    S3_REGION: z.string().default('us-east-1'),
    S3_BUCKET: required,
    S3_ACCESS_KEY_ID: required,
    S3_SECRET_ACCESS_KEY: required,
    S3_FORCE_PATH_STYLE: z
      .enum(['true', 'false'], 'must be true or false')
      .transform((value) => value === 'true')
      .optional(),
    MAX_FILE_BYTES: wholeNumber(MAX_OBJECT_BYTES).default(100 * MB),
    MAX_SPACE_BYTES: wholeNumber(Number.MAX_SAFE_INTEGER).optional(),
  })
  .transform((env) => ({
    storage: {
      endpoint: env.S3_ENDPOINT,
      region: env.S3_REGION,
      bucket: env.S3_BUCKET,
      accessKeyId: env.S3_ACCESS_KEY_ID,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY,
      forcePathStyle: env.S3_FORCE_PATH_STYLE ?? env.S3_ENDPOINT !== undefined,
    },
    maxFileBytes: env.MAX_FILE_BYTES,
    /** Null without a limit. */
    maxSpaceBytes: env.MAX_SPACE_BYTES ?? null,
  }));

export type DriveConfig = z.output<typeof driveVariables>;
