import { randomBytes } from 'node:crypto';
import { connect } from 'node:net';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { type TestApp, testApp } from './helpers.js';

const PATH = '/v1/live';
const upgraded: string[] = [];
const routes: FastifyPluginAsyncZod = async (app) => {
  app.acceptUpgrades(PATH, (request, socket) => {
    upgraded.push(request.url ?? '');
    socket.end('HTTP/1.1 101 Switching Protocols\r\n\r\n');
  });
  app.post('/v1/echo', { config: { access: 'public' } }, async (request) => request.body);
};

let test1: TestApp;
let port: number;
beforeAll(async () => {
  test1 = await testApp({ routes, config: { corsOrigins: ['https://app.example.com'] } });
  await test1.app.listen({ host: '127.0.0.1', port: 0 });
  ({ port } = test1.app.server.address() as { port: number });
});
afterAll(() => test1.close());

/** Sends a request as it is, and returns the whole answer. */
const send = (lines: string[], body = '') =>
  new Promise<string>((resolve, reject) => {
    let answer = '';
    const socket = connect(port, '127.0.0.1');
    socket.on('data', (data) => {
      answer += data;
    });
    socket.on('close', () => resolve(answer)).on('error', reject);
    socket.write(`${[...lines, 'host: test'].join('\r\n')}\r\n\r\n${body}`);
  });
const upgrade = (path: string, headers: string[] = []) =>
  send([
    `GET ${path} HTTP/1.1`,
    'connection: Upgrade, close',
    'upgrade: websocket',
    'sec-websocket-version: 13',
    `sec-websocket-key: ${randomBytes(16).toString('base64')}`,
    ...headers,
  ]);

test('a browser must come from an allowed origin, and other clients have none', async () => {
  expect(await upgrade(PATH)).toContain(' 101 ');
  expect(await upgrade(`${PATH}?x=1`, ['origin: https://app.example.com'])).toContain(' 101 ');
  const others = ['https://evil.example.com', 'https://app.example.com.evil.example', 'null', ''];
  for (const origin of others) {
    const answer = await upgrade(PATH, [`origin: ${origin}`]);
    expect(answer).toContain('HTTP/1.1 403 ');
    expect(JSON.parse(answer.split('\r\n\r\n')[1] ?? '')).toMatchObject({
      status: 403,
      code: 'origin_not_allowed',
    });
  }
  expect(upgraded).toEqual([PATH, `${PATH}?x=1`]);
});

test('an upgrade elsewhere opens no connection', async () => {
  const [head] = (await upgrade('/v1/echo')).split('\r\n');
  expect(head).toMatch(/ 40[04] /);
});

// Local versions before 24.9 cannot tell the two apart. The images have a newer one.
const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
test.skipIf(major === 24 && minor < 9)('a request that offers HTTP/2 is answered', async () => {
  // The HTTP client of Java sends this with ordinary requests.
  const answer = await send(
    [
      'POST /v1/echo HTTP/1.1',
      'connection: Upgrade, HTTP2-Settings, close',
      'upgrade: h2c',
      'http2-settings: AAEAAEAAAAIAAAAA',
      'content-type: application/json',
      'content-length: 7',
    ],
    '{"a":1}',
  );
  expect(answer).toContain(' 200 ');
  expect(answer).toContain('{"a":1}');
});

test('a token is checked outside a request, with the time until it is accepted', async () => {
  const { app, issuer } = test1;
  const exp = Math.floor(Date.now() / 1000) + 60;
  const claims = { sub: 'ada', name: 'Ada', roomId: 'acme', role: 'member', exp };
  const { identity, expiresAt, acceptedUntil } = await app.identify(await issuer.sign(claims));
  expect(identity.actor).toMatchObject({ kind: 'user', userId: 'ada' });
  expect([expiresAt, acceptedUntil]).toEqual([exp * 1000, (exp + 30) * 1000]);
  await expect(app.identify(await issuer.sign({ exp: exp - 100 }))).rejects.toMatchObject({
    code: 'token_expired',
  });
  await expect(app.identify('x')).rejects.toMatchObject({ code: 'invalid_token' });
});
