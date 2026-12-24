import { createPublicKey, type KeyObject } from 'node:crypto';
import { z } from 'zod';

export interface Config<Own = unknown> {
  coreDatabaseUrl: string;
  /** The service's own database. Set only when `loadConfig` was asked for it. */
  databaseUrl?: string;
  publicUrl: string;
  jwtIssuer: string;
  /** Where the adopter's public keys come from. */
  jwtKeys: { url: URL } | { publicKey: KeyObject; alg: string };
  jwksMaxStaleSeconds: number;
  /** SHA-256 hashes of the accepted server keys. Empty when the server API is disabled. */
  serverKeyHashes: Buffer[];
  corsOrigins: string[];
  port: number;
  logLevel: string;
  /** The variables that only this service has. */
  own: Own;
}

/** A problem the operator has to fix. Its message is safe to print. */
export class StartupError extends Error {
  override readonly name = 'StartupError';
}

const list = z
  .string()
  .default('')
  .transform((value) =>
    value
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean),
  );

const required = (check: z.ZodType<string, string>) => z.string('is required').pipe(check);
const httpUrl = z.url({ protocol: /^https?$/, error: 'must be an http(s) URL' });

const postgresUrl = z.url({ protocol: /^postgres(ql)?$/, error: 'must be a postgres:// URL' });

// Messages never include the value, because it may be a secret.
const variables = z.object({
  CORE_DATABASE_URL: required(postgresUrl),
  DATABASE_URL: postgresUrl.optional(),
  PUBLIC_URL: required(httpUrl),
  JWT_ISSUER: z.string('is required'),
  JWT_JWKS_URL: httpUrl.transform((url) => new URL(url)).optional(),
  JWT_PUBLIC_KEY: z.string().transform(parsePublicKey).optional(),
  SERVER_KEY_HASHES: list.pipe(
    z.array(
      z
        .string()
        .regex(/^[0-9a-f]{64}$/i, 'must contain SHA-256 hashes, 64 hexadecimal characters each')
        .transform((hash) => Buffer.from(hash, 'hex')),
    ),
  ),
  CORS_ORIGINS: list.pipe(
    z.array(z.string().refine(isOrigin, 'must contain origins such as https://app.example.com')),
  ),
  JWKS_MAX_STALE_SECONDS: z.coerce
    .number('must be a whole number, at least 60')
    .int('must be a whole number, at least 60')
    .min(60, 'must be a whole number, at least 60')
    .default(3600),
  PORT: z.coerce
    .number('must be a whole number from 0 to 65535')
    .int('must be a whole number from 0 to 65535')
    .min(0, 'must be a whole number from 0 to 65535')
    .max(65535, 'must be a whole number from 0 to 65535')
    .default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});

export interface ConfigOptions<Own> {
  /** Makes `DATABASE_URL` required. */
  ownDatabase?: boolean | undefined;
  /**
   * An object schema of the variables that only this service has. Its messages must not contain the
   * values, because they are printed.
   */
  variables?: z.ZodType<Own> | undefined;
}

/** Reads the configuration, or throws a `StartupError` that lists every problem. */
export function loadConfig<Own = undefined>(
  env: NodeJS.ProcessEnv,
  { ownDatabase = false, variables: ownVariables }: ConfigOptions<Own> = {},
): Config<Own> {
  // Docker Compose passes unset variables as empty strings.
  const given = Object.fromEntries(Object.entries(env).filter(([, value]) => value?.trim()));
  const result = variables.safeParse(given);
  const own = ownVariables?.safeParse(given);
  const problems = [...(result.error?.issues ?? []), ...(own?.error?.issues ?? [])].map(
    (issue) => `${String(issue.path[0])}: ${issue.message}`,
  );
  if (!given.JWT_JWKS_URL === !given.JWT_PUBLIC_KEY) {
    problems.push('JWT_JWKS_URL, JWT_PUBLIC_KEY: set exactly one of them');
  }
  if (ownDatabase && !given.DATABASE_URL) problems.push('DATABASE_URL: is required');
  // Each database has its own migrations, so sharing one would mix them up.
  if (ownDatabase && given.DATABASE_URL && given.DATABASE_URL === given.CORE_DATABASE_URL) {
    problems.push('DATABASE_URL: must be a different database than CORE_DATABASE_URL');
  }
  const jwtKeys = result.data?.JWT_JWKS_URL
    ? { url: result.data.JWT_JWKS_URL }
    : result.data?.JWT_PUBLIC_KEY;
  if (!result.data || !jwtKeys || problems.length) {
    const lines = [...new Set(problems)].map((problem) => `- ${problem}`);
    throw new StartupError(['Invalid configuration:', ...lines].join('\n'));
  }
  const { data } = result;
  return {
    coreDatabaseUrl: data.CORE_DATABASE_URL,
    ...(ownDatabase && data.DATABASE_URL && { databaseUrl: data.DATABASE_URL }),
    publicUrl: data.PUBLIC_URL,
    jwtIssuer: data.JWT_ISSUER,
    jwtKeys,
    jwksMaxStaleSeconds: data.JWKS_MAX_STALE_SECONDS,
    serverKeyHashes: data.SERVER_KEY_HASHES,
    corsOrigins: data.CORS_ORIGINS,
    port: data.PORT,
    logLevel: data.LOG_LEVEL,
    own: own?.data as Own,
  };
}

function isOrigin(value: string): boolean {
  return URL.canParse(value) && new URL(value).origin === value;
}

/** Accepts a PEM key, also with `\n` written out, as is common in .env files. */
function parsePublicKey(value: string, context: z.RefinementCtx) {
  const pem = value.replaceAll('\\n', '\n');
  try {
    // Node.js would silently derive the public key from a private one.
    if (pem.includes('PRIVATE KEY')) throw new Error();
    const publicKey = createPublicKey(pem);
    const alg = algorithmOf(publicKey);
    if (alg) return { publicKey, alg };
  } catch {
    // Reported below.
  }
  context.addIssue('must be a PEM public key: RSA of at least 2048 bits, P-256 or Ed25519');
  return z.NEVER;
}

function algorithmOf(key: KeyObject): string | undefined {
  const { modulusLength = 0, namedCurve } = key.asymmetricKeyDetails ?? {};
  if (key.asymmetricKeyType === 'rsa' && modulusLength >= 2048) return 'RS256';
  if (key.asymmetricKeyType === 'ec' && namedCurve === 'prime256v1') return 'ES256';
  if (key.asymmetricKeyType === 'ed25519') return 'EdDSA';
  return undefined;
}
