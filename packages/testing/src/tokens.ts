import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { exportJWK, exportSPKI, generateKeyPair, type JWK, SignJWT } from 'jose';

export const ISSUER = 'https://adopter.example.com';

export interface Issuer {
  jwk: JWK;
  publicKeyPem: string;
  /** Signs a valid token. An override set to undefined removes the claim. */
  sign(claims?: Record<string, unknown>): Promise<string>;
}

/** Plays the adopter's backend: owns a key pair and signs tokens with it. */
export async function createIssuer(alg = 'ES256'): Promise<Issuer> {
  const { publicKey, privateKey } = await generateKeyPair(alg, { extractable: true });
  const kid = randomUUID();
  const jwk: JWK = { ...(await exportJWK(publicKey)), kid, alg, use: 'sig' };
  return {
    jwk,
    publicKeyPem: await exportSPKI(publicKey),
    sign(claims: Record<string, unknown> = {}): Promise<string> {
      const now = Math.floor(Date.now() / 1000);
      return new SignJWT({
        iss: ISSUER,
        aud: 'roomtree',
        sub: 'ada',
        name: 'Ada',
        roomId: 'acme',
        iat: now,
        exp: now + 900,
        ...claims,
      })
        .setProtectedHeader({ alg, kid })
        .sign(privateKey);
    },
  };
}

/** Serves a JWKS that a test can change or break. */
export async function serveKeys(...keys: JWK[]) {
  const state = { keys, available: true, requests: 0 };
  const server = createServer((_request, response) => {
    state.requests += 1;
    response.statusCode = state.available ? 200 : 500;
    response.end(JSON.stringify({ keys: state.keys }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    state,
    url: new URL(`http://127.0.0.1:${port}/jwks.json`),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
