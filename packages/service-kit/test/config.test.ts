import { generateKeyPairSync } from 'node:crypto';
import { expect, test } from 'vitest';
import { z } from 'zod';
import { loadConfig } from '../src/config.js';

const env = {
  CORE_DATABASE_URL: 'postgres://user:password@localhost/core',
  PUBLIC_URL: 'https://chat.example.com',
  JWT_ISSUER: 'https://adopter.example.com',
  JWT_JWKS_URL: 'https://adopter.example.com/jwks.json',
};

const pem = (key: ReturnType<typeof generateKeyPairSync>['publicKey']) =>
  key.export({ type: 'spki', format: 'pem' }).toString();

test('defaults apply, and an empty variable counts as unset', () => {
  expect(loadConfig({ ...env, PORT: '', JWT_PUBLIC_KEY: '', SERVER_KEY_HASHES: '' })).toEqual({
    coreDatabaseUrl: env.CORE_DATABASE_URL,
    publicUrl: env.PUBLIC_URL,
    jwtIssuer: env.JWT_ISSUER,
    jwtKeys: { url: new URL(env.JWT_JWKS_URL) },
    jwksMaxStaleSeconds: 3600,
    serverKeyHashes: [],
    corsOrigins: [],
    port: 3000,
    logLevel: 'info',
  });
});

test('lists are split on commas', () => {
  const hashes = ['a'.repeat(64), 'B'.repeat(64)];
  const config = loadConfig({
    ...env,
    SERVER_KEY_HASHES: hashes.join(', '),
    CORS_ORIGINS: 'https://a.example.com,http://localhost:5173',
  });
  expect(config.serverKeyHashes.map((hash) => hash.toString('hex'))).toEqual(
    hashes.map((hash) => hash.toLowerCase()),
  );
  expect(config.corsOrigins).toEqual(['https://a.example.com', 'http://localhost:5173']);
});

test('every problem is reported at once, without secret values', () => {
  const load = () =>
    loadConfig({
      CORE_DATABASE_URL: 'mysql://user:hunter2@localhost',
      JWT_ISSUER: 'x',
      SERVER_KEY_HASHES: 'plain-key',
      CORS_ORIGINS: 'https://a.example.com/path',
      PORT: 'abc',
    });
  expect(load).toThrow(/CORE_DATABASE_URL: must be a postgres/);
  expect(load).toThrow(/PUBLIC_URL: is required/);
  expect(load).toThrow(/SERVER_KEY_HASHES: must contain SHA-256/);
  expect(load).toThrow(/CORS_ORIGINS: must contain origins/);
  expect(load).toThrow(/PORT: must be a whole number from 0 to 65535/);
  expect(load).toThrow(/JWT_JWKS_URL, JWT_PUBLIC_KEY: set exactly one/);
  expect(load).not.toThrow(/hunter2|plain-key/);
});

test('both key sources at once are refused', () => {
  const key = pem(generateKeyPairSync('ed25519').publicKey);
  expect(() => loadConfig({ ...env, JWT_PUBLIC_KEY: key })).toThrow(/set exactly one/);
});

test('a public key determines the algorithm', () => {
  const load = (key: string) =>
    loadConfig({ ...env, JWT_JWKS_URL: undefined, JWT_PUBLIC_KEY: key }).jwtKeys;
  const ed25519 = generateKeyPairSync('ed25519');
  expect(load(pem(ed25519.publicKey))).toMatchObject({ alg: 'EdDSA' });
  expect(load(pem(ed25519.publicKey).replaceAll('\n', '\\n'))).toMatchObject({ alg: 'EdDSA' });
  const p256 = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  expect(load(pem(p256.publicKey))).toMatchObject({ alg: 'ES256' });
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  expect(load(pem(rsa.publicKey))).toMatchObject({ alg: 'RS256' });

  const weak = generateKeyPairSync('rsa', { modulusLength: 1024 });
  expect(() => load(pem(weak.publicKey))).toThrow(/must be a PEM public key/);
  const secret = ed25519.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  expect(() => load(secret)).toThrow(/must be a PEM public key/);
  expect(() => load('nonsense')).toThrow(/must be a PEM public key/);
});

test('numeric variables report their limits', () => {
  const withEnv = (extra: NodeJS.ProcessEnv) => () => loadConfig({ ...env, ...extra });
  expect(withEnv({ PORT: '70000' })).toThrow(/PORT: must be a whole number from 0 to 65535/);
  expect(withEnv({ PORT: '1.5' })).toThrow(/PORT: must be a whole number from 0 to 65535/);
  expect(withEnv({ PORT: 'abc' })).toThrow(/PORT: must be a whole number from 0 to 65535/);
  expect(withEnv({ JWKS_MAX_STALE_SECONDS: '30' })).toThrow(
    /JWKS_MAX_STALE_SECONDS: must be a whole number, at least 60/,
  );
});

test('a whitespace-only variable counts as unset', () => {
  expect(loadConfig({ ...env, PORT: '  ' }).port).toBe(3000);
});

test('a service with its own database needs a second address', () => {
  const load = (databaseUrl?: string) =>
    loadConfig({ ...env, DATABASE_URL: databaseUrl }, { ownDatabase: true });
  expect(load('postgres://localhost/chat').databaseUrl).toBe('postgres://localhost/chat');
  expect(() => load()).toThrow('DATABASE_URL: is required');
  expect(() => load(env.CORE_DATABASE_URL)).toThrow('DATABASE_URL: must be a different database');
});

test('the problems of own variables are reported together with the common ones', () => {
  const variables = z.object({
    S3_BUCKET: z.string('is required'),
    S3_REGION: z.string().default('us-east-1'),
  });
  const load = () => loadConfig({ JWT_ISSUER: 'x', S3_BUCKET: ' ' }, { variables });
  expect(load).toThrow(/PUBLIC_URL: is required/);
  expect(load).toThrow(/S3_BUCKET: is required/);
  expect(loadConfig({ ...env, S3_BUCKET: 'files' }, { variables }).own).toEqual({
    S3_BUCKET: 'files',
    S3_REGION: 'us-east-1',
  });
});
