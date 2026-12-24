import { createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { createIssuer, ISSUER, serveKeys } from '@roomtree/testing';
import { SignJWT, UnsecuredJWT } from 'jose';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createTokenVerifier } from '../src/tokens.js';

const issuer = await createIssuer();
let jwks: Awaited<ReturnType<typeof serveKeys>>;
const failures: unknown[] = [];
beforeEach(async () => {
  failures.length = 0;
  jwks = await serveKeys(issuer.jwk);
});
afterEach(async () => {
  vi.useRealTimers();
  await jwks.close();
});

const verifier = () =>
  createTokenVerifier(
    {
      jwtIssuer: ISSUER,
      jwtKeys: { url: jwks.url },
      jwksMaxStaleSeconds: 3600,
    },
    (error) => failures.push(error),
  );

const now = () => Math.floor(Date.now() / 1000);
/** Moves the clock without faking timers, which would stop network requests. */
const advance = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);

/** Replaces the kid in a token's header. The signature no longer matches, which is fine for these tests. */
const withKid = (token: string, kid: string) => {
  const [header, payload, signature] = token.split('.');
  const json = JSON.parse(Buffer.from(header as string, 'base64url').toString());
  const encoded = Buffer.from(JSON.stringify({ ...json, kid })).toString('base64url');
  return [encoded, payload, signature].join('.');
};

test('a valid token gives its claims, and null counts as missing', async () => {
  const token = await issuer.sign({ role: 'member', email: null, extra: 1 });
  expect(await verifier()(token)).toEqual({
    sub: 'ada',
    name: 'Ada',
    roomId: 'acme',
    iat: expect.any(Number),
    exp: expect.any(Number),
    role: 'member',
  });
});

test.each(['RS256', 'ES256', 'EdDSA'])('%s is accepted', async (alg) => {
  const other = await createIssuer(alg);
  jwks.state.keys = [other.jwk];
  await expect(verifier()(await other.sign())).resolves.toMatchObject({ sub: 'ada' });
});

test.each([
  ['another issuer', { iss: 'https://evil.example.com' }],
  ['another audience', { aud: 'other' }],
  ['no expiry', { exp: undefined }],
  ['no issue time', { iat: undefined }],
  ['an issue time in the future', { iat: now() + 120 }],
  ['no subject', { sub: undefined }],
  ['no name', { name: undefined }],
  ['no room', { roomId: undefined }],
  ['an unknown role', { role: 'owner' }],
])('a token with %s is refused', async (_case, claims) => {
  const token = await issuer.sign(claims);
  await expect(verifier()(token)).rejects.toMatchObject({ code: 'invalid_token' });
});

test('an expired token has its own code, after a tolerance of 30 seconds', async () => {
  const verify = verifier();
  await expect(verify(await issuer.sign({ exp: now() - 20 }))).resolves.toBeDefined();
  await expect(verify(await issuer.sign({ exp: now() - 40 }))).rejects.toMatchObject({
    code: 'token_expired',
  });
});

test('disallowed algorithms, foreign signatures and garbage are refused', async () => {
  const claims = { iss: ISSUER, aud: 'roomtree', sub: 'a', name: 'A', roomId: 'r' };
  const hs256 = await new SignJWT(claims)
    .setProtectedHeader({ alg: 'HS256', kid: issuer.jwk.kid as string })
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(new TextEncoder().encode(issuer.publicKeyPem));
  const none = new UnsecuredJWT(claims).setIssuedAt().setExpirationTime('5m').encode();
  const foreign = (await (await createIssuer()).sign()).split('.');
  const [header] = (await issuer.sign()).split('.');
  const forged = [header, foreign[1], foreign[2]].join('.');
  for (const token of [hs256, none, forged, 'garbage']) {
    await expect(verifier()(token)).rejects.toMatchObject({ code: 'invalid_token' });
  }
});

test('malformed headers and unusable keys give invalid_token', async () => {
  const nested = `{"alg":"ES256","a":${'['.repeat(4000)}${']'.repeat(4000)}}`;
  const hostile = [
    Buffer.from(nested).toString('base64url'),
    Buffer.from('{}').toString('base64url'),
    'AA',
  ].join('.');
  await expect(verifier()(hostile)).rejects.toMatchObject({ code: 'invalid_token' });

  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 1024 });
  jwks.state.keys = [
    { ...publicKey.export({ format: 'jwk' }), kid: 'weak', alg: 'RS256', use: 'sig' },
  ];
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'weak' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      iss: ISSUER,
      aud: 'roomtree',
      sub: 'a',
      name: 'A',
      roomId: 'r',
      iat: now(),
      exp: now() + 900,
    }),
  ).toString('base64url');
  const signature = sign('sha256', Buffer.from(`${header}.${payload}`), privateKey).toString(
    'base64url',
  );
  await expect(verifier()([header, payload, signature].join('.'))).rejects.toMatchObject({
    code: 'invalid_token',
  });
});

test('an unknown key triggers one refetch every 30 seconds', async () => {
  const verify = verifier();
  await verify(await issuer.sign());
  const rotated = await createIssuer();
  jwks.state.keys = [rotated.jwk];
  await expect(verify(await rotated.sign())).rejects.toMatchObject({ code: 'invalid_token' });
  expect(jwks.state.requests).toBe(1);
  advance(31);
  const token = await rotated.sign();
  await Promise.all([verify(token), verify(token), verify(token)]);
  expect(jwks.state.requests).toBe(2);
});

test('a malformed key does not block rotation', async () => {
  const bad = { kty: 'EC', crv: 'P-256', x: 'AA', y: 'AA', kid: 'bad', alg: 'ES256', use: 'sig' };
  jwks.state.keys = [bad, issuer.jwk];
  const verify = verifier();
  await verify(await issuer.sign());
  await expect(verify(withKid(await issuer.sign(), 'bad'))).rejects.toMatchObject({
    code: 'invalid_token',
  });
  const rotated = await createIssuer();
  jwks.state.keys = [bad, rotated.jwk];
  advance(31);
  await expect(verify(withKid(await issuer.sign(), 'bad'))).rejects.toMatchObject({
    code: 'invalid_token',
  });
  await expect(verify(await rotated.sign())).resolves.toMatchObject({ sub: 'ada' });
  expect(failures).toHaveLength(0);
});

test('a public key from the configuration works', async () => {
  const verify = createTokenVerifier(
    {
      jwtIssuer: ISSUER,
      jwtKeys: { publicKey: createPublicKey(issuer.publicKeyPem), alg: 'ES256' },
      jwksMaxStaleSeconds: 3600,
    },
    (error) => failures.push(error),
  );
  await expect(verify(await issuer.sign())).resolves.toMatchObject({ sub: 'ada' });
  await expect(verify(await (await createIssuer()).sign())).rejects.toMatchObject({
    code: 'invalid_token',
  });
});

test('when the JWKS fails, the last keys work for an hour', async () => {
  const verify = verifier();
  await verify(await issuer.sign());
  jwks.state.available = false;
  advance(3000);
  await verify(await issuer.sign());
  await verify(await issuer.sign());
  await vi.waitFor(() => expect(jwks.state.requests).toBe(2));
  advance(700);
  await expect(verify(await issuer.sign())).rejects.toMatchObject({ code: 'service_unavailable' });
  expect(failures.length).toBeGreaterThan(0);
  advance(2);
  jwks.state.available = true;
  await expect(verify(await issuer.sign())).resolves.toBeDefined();
});

test('unknown keys do not flood a failing JWKS', async () => {
  const verify = verifier();
  await verify(await issuer.sign());
  jwks.state.available = false;
  advance(31);
  const token = await (await createIssuer()).sign();
  await expect(verify(token)).rejects.toMatchObject({ code: 'service_unavailable' });
  await expect(verify(token)).rejects.toMatchObject({ code: 'service_unavailable' });
  await expect(verify(await issuer.sign())).resolves.toBeDefined();
  expect(jwks.state.requests).toBe(2);
});

test('a removed key stops working after a background refresh', async () => {
  const verify = verifier();
  await verify(await issuer.sign());
  jwks.state.keys = [(await createIssuer()).jwk];
  advance(601);
  const token = await issuer.sign();
  await vi.waitFor(() => expect(verify(token)).rejects.toMatchObject({ code: 'invalid_token' }));
});
