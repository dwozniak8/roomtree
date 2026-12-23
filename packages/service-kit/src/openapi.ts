import swagger from '@fastify/swagger';
import type { FastifyInstance } from 'fastify';
import {
  createJsonSchemaTransform,
  createJsonSchemaTransformObject,
} from 'fastify-type-provider-zod';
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

const options: Parameters<typeof createJsonSchemaTransform>[0] = {
  zodToJsonConfig: {
    override: ({ zodSchema, jsonSchema }) => {
      const { def } = zodSchema._zod;
      if (def.type === 'undefined') jsonSchema.type = 'null';
      // Only strict objects refuse unknown fields. Responses may gain fields in a minor version.
      if (def.type === 'object' && !('catchall' in def && def.catchall)) {
        delete jsonSchema.additionalProperties;
      }
      // The format says the same as these very long patterns.
      if (jsonSchema.format) delete jsonSchema.pattern;
    },
  },
};
const transform = createJsonSchemaTransform(options);
const transformObject = createJsonSchemaTransformObject(options);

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
      return transform({ ...document, schema: { ...schema, response, security } });
    },
    transformObject: (document) => {
      const result = transformObject(document) as OpenAPIV3_1.Document;
      // The library adds an `…Input` copy of every named schema, also when no request uses it.
      const text = JSON.stringify(result);
      const schemas = Object.entries(result.components?.schemas ?? {}).filter(
        ([id]) => !id.endsWith('Input') || text.includes(`"#/components/schemas/${id}"`),
      );
      return {
        ...result,
        components: { ...result.components, schemas: Object.fromEntries(schemas) },
      };
    },
  });
}
