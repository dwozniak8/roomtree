import { createIssuer, ISSUER, serveKeys } from '@roomtree/testing';
import { SignJWT, UnsecuredJWT } from 'jose';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createTokenVerifier } from '../src/tokens.js';

const issuer = await createIssuer();
let jwks: Awaited<ReturnType<typeof serveKeys>>;
beforeEach(async () => {
  jwks = await serveKeys(issuer.jwk);
});
afterEach(async () => {
  vi.useRealTimers();
  await jwks.close();
});

const verifier = () =>
  createTokenVerifier({
    jwtIssuer: ISSUER,
    jwtKeys: { url: jwks.url },
    jwksMaxStaleSeconds: 3600,
  });

const now = () => Math.floor(Date.now() / 1000);
/** Moves the clock without faking timers, which would stop network requests. */
const advance = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);

test('a valid token gives its claims, and null counts as missing', async () => {
  const token = await issuer.sign({ role: 'member', email: null, extra: 1 });
  expect(await verifier()(token)).toEqual({
    sub: 'ada',
    name: 'Ada',
    roomId: 'acme',
    iat: expect.any(Number),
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
  await expect(verify(token)).rejects.toMatchObject({ code: 'invalid_token' });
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
