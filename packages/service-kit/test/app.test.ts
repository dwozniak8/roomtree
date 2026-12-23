import { createDatabase, createSpace, getUser } from '@roomtree/core';
import { serveKeys } from '@roomtree/testing';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { z } from 'zod';
import { identityOf } from '../src/auth.js';
import { migratedDatabase, SERVER_KEY, type TestApp, testApp } from './helpers.js';

const logs: string[] = [];
let counted = 0;
let kit: TestApp;
beforeAll(async () => {
  const db = await migratedDatabase();
  kit = await testApp({
    db,
    config: { corsOrigins: ['https://app.example.com'], logLevel: 'info' },
    logStream: { write: (line) => logs.push(line) },
    routes: async (app) => {
      app.get('/user', { config: { access: 'user' } }, async (request) => identityOf(request));
      app.get('/server', { config: { access: 'server' } }, async (request) => request.actor);
      app.get('/any/:id', { config: { access: 'any' } }, async (request) => request.actor);
      app.post(
        '/spaces',
        {
          config: { access: 'server' },
          schema: { body: z.strictObject({ name: z.string().min(1) }) },
        },
        async (request) => createSpace(db, request.body),
      );
      app.get('/counted', { config: { access: 'public' } }, async () => {
        counted += 1;
        return 'ok';
      });
      app.get('/string', { config: { access: 'public' } }, () => Promise.reject('boom'));
      // A real Drizzle error: the table is renamed for the duration of the query.
      app.get('/log/query', { config: { access: 'public' } }, async (request) => {
        await db.$client.query('alter table users rename to users_moved');
        try {
          await getUser(db, 'secret-param').catch((error: unknown) => {
            request.log.error(error);
            request.log.error({ err: error });
            request.log.error(error, undefined);
            request.log.error({ err: error }, undefined);
          });
        } finally {
          await db.$client.query('alter table users_moved rename to users');
        }
        return { status: 'ok' };
      });
      app.get('/fail', { config: { access: 'public' } }, async () => {
        throw new Error('internal details');
      });
      app.get(
        '/wrong',
        {
          config: { access: 'public' },
          schema: { response: { 200: z.object({ a: z.string() }) } },
        },
        async () => ({ b: 1 }) as never,
      );
    },
  });
});
afterAll(() => kit.close());

const bearer = async () => ({
  authorization: `Bearer ${await kit.issuer.sign({ role: 'admin' })}`,
});

test('errors follow RFC 9457', async () => {
  const response = await kit.call({}, 'GET', '/user');
  expect(response.headers).toMatchObject({
    'content-type': 'application/problem+json',
    'www-authenticate': 'Bearer',
  });
  expect(response.body).toEqual({
    type: 'urn:roomtree:error:credentials_required',
    title: 'The credentials this route needs are missing',
    status: 401,
    code: 'credentials_required',
    requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
  });
});

test('each route accepts only its own kind of credentials', async () => {
  const token = await bearer();
  const key = { 'x-roomtree-key': SERVER_KEY };
  const code = async (headers: Record<string, string>, url: string) =>
    (await kit.call(headers, 'GET', url)).body?.code;

  expect((await kit.call(token, 'GET', '/user')).body.actor.userId).toBe('ada');
  expect((await kit.call(token, 'GET', '/any/x')).body).toMatchObject({ kind: 'user' });
  expect((await kit.call(key, 'GET', '/any/x')).body).toEqual({ kind: 'server' });
  expect((await kit.call(key, 'GET', '/server')).body).toEqual({ kind: 'server' });
  expect(await code(key, '/user')).toBe('credentials_required');
  expect(await code(token, '/server')).toBe('credentials_required');
  expect(await code({ ...token, ...key }, '/user')).toBe('ambiguous_credentials');
  expect(await code({ 'x-roomtree-key': 'wrong' }, '/server')).toBe('invalid_server_key');
  expect(await code({ authorization: 'Bearer x' }, '/user')).toBe('invalid_token');
  expect(await code({ authorization: 'Basic x' }, '/user')).toBe('credentials_required');
});

test('without configured keys, the server API is closed', async () => {
  const closed = await testApp({
    config: { serverKeyHashes: [] },
    routes: async (app) => {
      app.get('/server', { config: { access: 'server' } }, async () => 'open');
    },
  });
  expect(await closed.asServer('GET', '/server')).toMatchObject({ status: 401 });
  await closed.close();
});

test('a route that does not declare its access cannot be added', async () => {
  const routes: FastifyPluginAsyncZod = async (app) => {
    app.get('/forgotten', async () => 'open');
  };
  await expect(testApp({ db: kit.db, routes })).rejects.toThrow(/access is required/);
});

test('malformed requests get stable codes', async () => {
  const headers = { 'x-roomtree-key': SERVER_KEY };
  const post = async (payload: string, type = 'application/json') => {
    const response = await kit.app.inject({
      method: 'POST',
      url: '/spaces',
      headers: { ...headers, 'content-type': type },
      payload,
    });
    return [response.statusCode, response.json().code];
  };
  expect(await post('{')).toEqual([400, 'bad_request']);
  expect(await post('a', 'text/plain')).toEqual([415, 'unsupported_media_type']);
  expect(await post(`"${'a'.repeat(1024 * 1024)}"`)).toEqual([413, 'payload_too_large']);
  expect(await post('{"name":"a\\u0000b"}')).toEqual([400, 'bad_request']);
  expect((await kit.call(headers, 'GET', '/any/%zz')).body.code).toBe('bad_request');
  expect((await kit.call({}, 'GET', '/nothing')).body.code).toBe('route_not_found');

  const invalid = await kit.call(headers, 'POST', '/spaces', { name: '', nmae: 'x' });
  expect(invalid).toMatchObject({ status: 400, body: { code: 'validation_failed' } });
  expect(invalid.body.errors.map((error: { field: string }) => error.field)).toContain('name');
});

test('CORS allows only configured origins, also on errors', async () => {
  const allowed = await kit.call({ origin: 'https://app.example.com' }, 'GET', '/user');
  expect(allowed.headers['access-control-allow-origin']).toBe('https://app.example.com');
  const other = await kit.call({ origin: 'https://evil.example.com' }, 'GET', '/user');
  expect(other.headers['access-control-allow-origin']).toBeUndefined();
  const preflight = await kit.app.inject({
    method: 'OPTIONS',
    url: '/any/x',
    headers: {
      origin: 'https://app.example.com',
      'access-control-request-method': 'PATCH',
      'access-control-request-headers': 'authorization',
    },
  });
  expect(preflight.statusCode).toBe(204);
  expect(preflight.headers['access-control-allow-methods']).toContain('PATCH');
});

test('an unreachable database gives 503 and never access', async () => {
  const db = createDatabase('postgres://nobody@127.0.0.1:1/none');
  const down = await testApp({
    db,
    config: { logLevel: 'silent' },
    routes: async (app) => {
      app.get('/user', { config: { access: 'user' } }, async () => 'open');
    },
  });
  expect(await down.call({}, 'GET', '/health/live')).toMatchObject({ status: 200 });
  expect(await down.call({}, 'GET', '/health/ready')).toMatchObject({ status: 503 });
  expect(await down.as({}, 'GET', '/user')).toMatchObject({
    status: 503,
    body: { code: 'service_unavailable' },
  });
  await down.close();
  expect(await kit.call({}, 'GET', '/health/ready')).toMatchObject({ status: 200 });
});

test('internal failures reveal nothing to the client', async () => {
  for (const url of ['/fail', '/wrong']) {
    const { status, body } = await kit.call({}, 'GET', url);
    expect([status, body.code]).toEqual([500, 'internal_error']);
    expect(JSON.stringify(body)).not.toContain('details');
  }
});

test('logs carry the request ID and no tokens, keys or profile data', async () => {
  logs.length = 0;
  const secret = { sub: 'secret-sub', name: 'Secret Name', email: 'secret@example.com' };
  const token = await kit.issuer.sign({ ...secret, role: 'admin' });
  const headers = { authorization: `Bearer ${token}` };
  await kit.call(headers, 'GET', '/user');
  await kit.call(
    { authorization: `Bearer ${await kit.issuer.sign({ ...secret, aud: 'x' })}` },
    'GET',
    '/user',
  );
  await kit.asServer('GET', '/any/secret-sub');
  await kit.db.$client.query('alter table users rename to users_moved');
  const failed = await kit.call(headers, 'GET', '/user');
  await kit.db.$client.query('alter table users_moved rename to users');

  expect(failed.status).toBe(500);
  const output = logs.join('');
  expect(output).toContain(`"requestId":"${failed.body.requestId}"`);
  expect(output).toContain('Failed query');
  expect(output).toContain('unexpected \\"aud\\" claim value');
  expect(output).not.toMatch(/secret|ey[JK]/i);
  expect(output).not.toContain(SERVER_KEY);
});

test('a failing JWKS endpoint is logged and answers 503', async () => {
  // No keys served, and the endpoint is down: a token signed with an unknown key cannot be checked.
  const keys = await serveKeys();
  keys.state.available = false;
  const jwksLogs: string[] = [];
  const app = await testApp({
    config: { jwtKeys: { url: keys.url }, logLevel: 'warn' },
    logStream: { write: (line) => jwksLogs.push(line) },
    routes: async (routes) => {
      routes.get('/user', { config: { access: 'user' } }, async () => 'open');
    },
  });
  try {
    const response = await app.as({}, 'GET', '/user');
    expect(response).toMatchObject({ status: 503, body: { code: 'service_unavailable' } });
    const warning = jwksLogs.map((line) => JSON.parse(line)).find((entry) => entry.level === 40);
    expect(warning?.msg).toBe('Could not fetch the JWKS');
  } finally {
    await app.close();
    await keys.close();
  }
});

test('a query error is logged without its parameters, however it is passed', async () => {
  logs.length = 0;
  expect((await kit.call({}, 'GET', '/log/query')).status).toBe(200);
  const output = logs.join('');
  expect(output.match(/"msg":"Failed query"/g)).toHaveLength(4);
  expect(output).not.toContain('secret-param');
});

test('a thrown string, not only an Error, becomes internal_error', async () => {
  for (const url of ['/string']) {
    const response = await kit.app.inject({ method: 'GET', url });
    expect(response.statusCode).toBe(500);
    expect(response.headers['content-type']).toBe('application/problem+json');
    expect(response.json().code).toBe('internal_error');
  }
});

test('an OPTIONS request without CORS headers is not answered as text and does not reach a route', async () => {
  counted = 0;
  const response = await kit.app.inject({ method: 'OPTIONS', url: '/counted' });
  expect(String(response.headers['content-type'] ?? '')).not.toContain('text/plain');
  expect(counted).toBe(0);
});

test('a token with a server key is ambiguous on every kind of route', async () => {
  const both = { ...(await bearer()), 'x-roomtree-key': SERVER_KEY };
  for (const url of ['/user', '/any/x', '/server']) {
    expect((await kit.call(both, 'GET', url)).body.code).toBe('ambiguous_credentials');
  }
});

test('HEAD and nested routes are protected without credentials', async () => {
  const nested = await testApp({
    routes: async (app) => {
      app.get('/user', { config: { access: 'user' } }, async () => 'open');
      await app.register(
        async (scope) => {
          scope.get('/deep', { config: { access: 'user' } }, async () => 'open');
        },
        { prefix: '/nested' },
      );
    },
  });
  try {
    const head = await nested.app.inject({ method: 'HEAD', url: '/user' });
    expect(head.statusCode).toBe(401);
    expect(head.headers['content-type']).toBe('application/problem+json');
    expect(await nested.call({}, 'GET', '/nested/deep')).toMatchObject({
      status: 401,
      body: { code: 'credentials_required' },
    });
  } finally {
    await nested.close();
  }
});

test('a nested route without config.access stops the server', async () => {
  const routes: FastifyPluginAsyncZod = async (app) => {
    await app.register(
      async (scope) => {
        scope.get('/forgotten', async () => 'open');
      },
      { prefix: '/nested' },
    );
  };
  await expect(testApp({ db: kit.db, routes })).rejects.toThrow(/access is required/);
});

test('a startup that fails closes the app, and reports why it failed', async () => {
  let closed = false;
  const routes: FastifyPluginAsyncZod = async (app) => {
    app.addHook('onClose', async () => {
      closed = true;
      throw new Error('closing failed too');
    });
    app.get('/forgotten', async () => 'open');
  };
  const app = testApp({ db: kit.db, routes, config: { logLevel: 'silent' } });
  await expect(app).rejects.toThrow(/access is required/);
  expect(closed).toBe(true);
});
