import swagger from '@fastify/swagger';
import type { FastifyInstance } from 'fastify';
import { jsonSchemaTransform, jsonSchemaTransformObject } from 'fastify-type-provider-zod';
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
      return jsonSchemaTransform({ ...document, schema: { ...schema, response, security } });
    },
    transformObject: jsonSchemaTransformObject,
  });
}
