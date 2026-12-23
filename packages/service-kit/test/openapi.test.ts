import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { z } from 'zod';
import { type TestApp, testApp } from './helpers.js';

type Schema = Record<string, unknown>;
interface Document {
  paths: Record<
    string,
    Record<
      string,
      {
        requestBody?: { content: Record<string, { schema: Schema }> };
        responses: Record<string, { content?: Record<string, { schema: Schema }> }>;
      }
    >
  >;
  components: { schemas: Record<string, Schema> };
}

// Named schemas: one used only in a response, one with a named schema inside, and one in a request.
const Inner = z.strictObject({ id: z.string() }).meta({ id: 'Inner' });
const Outer = z.strictObject({ inner: Inner, at: z.date() }).meta({ id: 'Outer' });
const Payload = z.strictObject({ name: z.string() }).meta({ id: 'Payload' });

const access = { access: 'public' } as const;

const routes: FastifyPluginAsyncZod = async (app) => {
  app.get('/t/outer', { config: access, schema: { response: { 200: Outer } } }, async () => ({
    inner: { id: 'x' },
    at: new Date(0),
  }));
  app.get(
    '/t/date',
    { config: access, schema: { response: { 200: z.strictObject({ at: z.date() }) } } },
    async () => ({ at: new Date(0) }),
  );
  app.post(
    '/t/union',
    {
      config: access,
      schema: {
        body: z.object({ note: z.union([z.string(), z.undefined()]).optional() }),
        response: { 200: z.object({}) },
      },
    },
    async () => ({}),
  );
  app.post(
    '/t/payload',
    { config: access, schema: { body: Payload, response: { 200: z.object({}) } } },
    async () => ({}),
  );
  app.get(
    '/t/msg',
    {
      config: access,
      schema: {
        response: {
          200: z.object({
            id: z.string().startsWith('msg_'),
            uuid: z.uuid(),
          }),
        },
      },
    },
    async () => ({ id: 'msg_1', uuid: '019b0000-0000-7000-8000-000000000000' }),
  );
};

let kit: TestApp;
let document: Document;
beforeAll(async () => {
  kit = await testApp({ routes });
  document = kit.app.swagger() as unknown as Document;
});
afterAll(() => kit.close());

/** The JSON schema of the response of a route, or of its request body. */
function responseSchema(path: string): Schema {
  return document.paths[path]?.get?.responses['200']?.content?.['application/json']
    ?.schema as Schema;
}
function requestSchema(path: string): Schema {
  return document.paths[path]?.post?.requestBody?.content['application/json']?.schema as Schema;
}
/** Follows a `$ref` to the component it names. */
function resolve(schema: Schema): Schema {
  const ref = schema.$ref as string | undefined;
  if (!ref) return schema;
  return document.components.schemas[ref.slice('#/components/schemas/'.length)] as Schema;
}

test('a response date is documented as a date-time string', () => {
  const at = (responseSchema('/t/date') as { properties: Record<string, Schema> }).properties.at;
  expect(at).toMatchObject({ type: 'string', format: 'date-time' });
});

test('an optional union with undefined in a request body is not nullable', () => {
  const note = (requestSchema('/t/union') as { properties: Record<string, Schema> }).properties
    .note;
  expect(JSON.stringify(note)).not.toContain('null');
});

test('a named schema used only in a response leaves no Input schemas', () => {
  const inputs = Object.keys(document.components.schemas).filter((id) => id.endsWith('Input'));
  expect(inputs).toEqual(['PayloadInput']);
  expect(document.components.schemas.Outer).toBeDefined();
  // Responses are not strict: a client accepts new fields from a later version.
  expect(document.components.schemas.Outer).not.toHaveProperty('additionalProperties');
  expect(document.components.schemas.Inner).not.toHaveProperty('additionalProperties');
});

test('a named schema used in a request body is kept, referenced, and refuses unknown fields', () => {
  const ref = requestSchema('/t/payload');
  expect(ref).toHaveProperty('$ref', '#/components/schemas/PayloadInput');
  expect(resolve(ref)).toMatchObject({ additionalProperties: false });
});

test('startsWith keeps its pattern, while a uuid loses its redundant one', () => {
  const properties = (responseSchema('/t/msg') as { properties: Record<string, Schema> })
    .properties;
  expect(properties.id).toHaveProperty('pattern');
  expect(properties.uuid).toMatchObject({ format: 'uuid' });
  expect(properties.uuid).not.toHaveProperty('pattern');
});
