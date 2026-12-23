import { loadConfig } from '@roomtree/service-kit';
import { expect, test } from 'vitest';
import { driveVariables } from '../src/config.js';

const env = {
  CORE_DATABASE_URL: 'postgres://localhost/core',
  DATABASE_URL: 'postgres://localhost/drive',
  PUBLIC_URL: 'https://drive.example.com',
  JWT_ISSUER: 'https://adopter.example.com',
  JWT_JWKS_URL: 'https://adopter.example.com/jwks.json',
  S3_BUCKET: 'files',
  S3_ACCESS_KEY_ID: 'id',
  S3_SECRET_ACCESS_KEY: 'hunter2',
};
const load = (changes: NodeJS.ProcessEnv = {}) =>
  loadConfig({ ...env, ...changes }, { ownDatabase: true, variables: driveVariables }).own;

test('defaults suit AWS, and an own endpoint uses path-style addresses', () => {
  expect(load()).toEqual({
    storage: {
      endpoint: undefined,
      region: 'us-east-1',
      bucket: 'files',
      accessKeyId: 'id',
      secretAccessKey: 'hunter2',
      forcePathStyle: false,
    },
    maxFileBytes: 104_857_600,
    maxSpaceBytes: null,
  });
  const endpoint = 'http://storage:7070';
  expect(load({ S3_ENDPOINT: endpoint }).storage).toMatchObject({ endpoint, forcePathStyle: true });
  expect(load({ S3_ENDPOINT: endpoint, S3_FORCE_PATH_STYLE: 'false' }).storage).toMatchObject({
    forcePathStyle: false,
  });
  expect(load({ MAX_FILE_BYTES: '10', MAX_SPACE_BYTES: '20' })).toMatchObject({
    maxFileBytes: 10,
    maxSpaceBytes: 20,
  });
});

test('every problem is reported, without secret values', () => {
  const broken = () =>
    load({
      PUBLIC_URL: undefined,
      S3_BUCKET: undefined,
      S3_ENDPOINT: 'hunter2',
      S3_FORCE_PATH_STYLE: 'hunter2',
      MAX_FILE_BYTES: '5368709121',
      MAX_SPACE_BYTES: 'many',
    });
  expect(broken).toThrow(/PUBLIC_URL: is required/);
  expect(broken).toThrow(/S3_BUCKET: is required/);
  expect(broken).toThrow(/S3_ENDPOINT: must be an http/);
  expect(broken).toThrow(/S3_FORCE_PATH_STYLE: must be true or false/);
  expect(broken).toThrow(/MAX_FILE_BYTES: must be a whole number from 1 to 5368709120/);
  expect(broken).toThrow(/MAX_SPACE_BYTES: must be a whole number/);
  expect(broken).not.toThrow(/hunter2/);
});
