import swagger from '@fastify/swagger';
import type { FastifyInstance } from 'fastify';
import { jsonSchemaTransform, jsonSchemaTransformObject } from 'fastify-type-provider-zod';
import type { OpenAPIV3_1 } from 'openapi-types';
import type { Access } from './auth.js';
import { problemSchema } from './errors.js';

const SECURITY: Record<Access, Record<string, string[]>[]> = {
  public: [],
  user: [{ userToken: [] }],
  server: [{ serverKey: [] }],
  any: [{ userToken: [] }, { serverKey: [] }],
};

const problem = {
  description: 'Error',
  content: { 'application/problem+json': { schema: problemSchema } },
};

const rawBody = {
  consumes: ['application/octet-stream'],
  body: { type: 'string', format: 'binary' },
};

const SCHEMA_PREFIX = '#/components/schemas/';

/** Calls `visit` on every object inside `node`, the node itself included. */
function visitObjects(node: unknown, visit: (object: Record<string, unknown>) => void): void {
  if (Array.isArray(node)) {
    for (const item of node) visitObjects(item, visit);
  } else if (node && typeof node === 'object') {
    visit(node as Record<string, unknown>);
    for (const value of Object.values(node)) visitObjects(value, visit);
  }
}

/** Adds to `names` every named schema that `node` reaches, directly or through other schemas. */
function reach(node: unknown, schemas: Record<string, unknown>, names: Set<string>): void {
  visitObjects(node, (object) => {
    const ref = object.$ref;
    if (typeof ref !== 'string' || !ref.startsWith(SCHEMA_PREFIX)) return;
    const name = ref.slice(SCHEMA_PREFIX.length);
    if (names.has(name)) return;
    names.add(name);
    reach(schemas[name], schemas, names);
  });
}

/**
 * Adjusts the finished document. The library's own transforms are kept as they are, so dates,
 * unions and the rest are documented the way the library documents them.
 */
function tidy(document: OpenAPIV3_1.Document): OpenAPIV3_1.Document {
  const schemas = (document.components?.schemas ?? {}) as Record<string, unknown>;
  const paths = document.paths ?? {};

  // Only an `…Input` schema that a path reaches, directly or through other schemas, stays.
  const reached = new Set<string>();
  reach(paths, schemas, reached);
  for (const name of Object.keys(schemas)) {
    if (name.endsWith('Input') && !reached.has(name)) delete schemas[name];
  }

  // Responses may gain fields in a minor version, so only requests refuse unknown fields.
  // A named schema without the `Input` suffix is only ever a response, because the library
  // gives a request its own `…Input` schema.
  for (const [name, schema] of Object.entries(schemas)) {
    if (!name.endsWith('Input')) allowExtraFields(schema);
  }
  for (const item of Object.values(paths)) {
    for (const operation of Object.values(item ?? {})) {
      const responses = (operation as { responses?: unknown } | undefined)?.responses;
      if (responses) allowExtraFields(responses);
    }
  }

  // A date-time or uuid format already says what its pattern says, so the pattern is redundant.
  visitObjects(document, (object) => {
    if (object.format === 'uuid' || object.format === 'date-time') delete object.pattern;
  });

  return document;
}

/** Removes `additionalProperties: false` from every object in `node`. */
function allowExtraFields(node: unknown): void {
  visitObjects(node, (object) => {
    if (object.additionalProperties === false) delete object.additionalProperties;
  });
}

/** Makes `app.swagger()` return the OpenAPI document of every route added afterwards. */
export async function addOpenApi(
  app: FastifyInstance,
  info: { title: string; version: string },
): Promise<void> {
  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info,
      components: {
        securitySchemes: {
          userToken: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
          serverKey: { type: 'apiKey', in: 'header', name: 'X-Roomtree-Key' },
        },
      },
    },
    transform: (document) => {
      const { schema, route } = document;
      const response = { ...(schema?.response as object), default: problem };
      const security = SECURITY[route.config?.access ?? 'public'];
      const result = jsonSchemaTransform({
        ...document,
        schema: { ...schema, response, security },
      });
      return route.config?.rawBody
        ? { ...result, schema: { ...result.schema, ...rawBody } }
        : result;
    },
    transformObject: (document) =>
      tidy(jsonSchemaTransformObject(document) as OpenAPIV3_1.Document),
  });
}
