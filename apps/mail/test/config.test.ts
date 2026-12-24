import { randomBytes } from 'node:crypto';
import { loadConfig } from '@roomtree/service-kit';
import { expect, test } from 'vitest';
import { mailVariables } from '../src/config.js';

const keys = [randomBytes(32), randomBytes(32)];
const encoded = keys.map((key) => key.toString('base64'));
const env = {
  CORE_DATABASE_URL: 'postgres://localhost/core',
  DATABASE_URL: 'postgres://localhost/mail',
  PUBLIC_URL: 'https://mail.example.com',
  JWT_ISSUER: 'https://adopter.example.com',
  JWT_JWKS_URL: 'https://adopter.example.com/jwks.json',
  IMAP_HOST: 'imap.example.com',
  SMTP_HOST: 'smtp.example.com',
  MAIL_ENCRYPTION_KEYS: encoded.join(', '),
};
const load = (changes: NodeJS.ProcessEnv = {}) =>
  loadConfig({ ...env, ...changes }, { ownDatabase: true, variables: mailVariables }).own;

test('TLS is required unless it is turned off by name', () => {
  expect(load()).toEqual({
    imap: { host: 'imap.example.com', port: 993, tls: 'implicit' },
    smtp: { host: 'smtp.example.com', port: 465, tls: 'implicit' },
    encryptionKeys: keys,
    maxMessageBytes: 26_214_400,
  });
  expect(load({ IMAP_PORT: '143' }).imap).toMatchObject({ port: 143, tls: 'starttls' });
  expect(load({ IMAP_PORT: '1143', MAIL_TLS: 'required' }).imap).toMatchObject({
    tls: 'starttls',
  });
  expect(load({ IMAP_PORT: '143', MAIL_TLS: 'off' }).imap).toMatchObject({ tls: 'off' });
  // The usual port for STARTTLS, and the one of the other protocol.
  for (const SMTP_PORT of ['587', '993']) {
    expect(load({ SMTP_PORT }).smtp).toMatchObject({ tls: 'starttls' });
  }
  expect(load({ SMTP_PORT: '465', MAIL_TLS: 'off' }).smtp).toMatchObject({ tls: 'off' });
  expect(load({ MAX_MESSAGE_BYTES: '1000' }).maxMessageBytes).toBe(1000);
});

test('the address of drive is optional, and nothing can follow it', () => {
  expect(load().driveUrl).toBeUndefined();
  expect(load({ DRIVE_URL: '' }).driveUrl).toBeUndefined();
  for (const DRIVE_URL of ['http://drive:3000', 'https://example.com/drive/']) {
    expect(load({ DRIVE_URL }).driveUrl).toBe(DRIVE_URL);
  }
  for (const DRIVE_URL of ['drive:3000', 'ftp://drive', 'hunter2', 'http://hunter2@drive/']) {
    expect(() => load({ DRIVE_URL })).toThrow(/DRIVE_URL: must be an/);
    expect(() => load({ DRIVE_URL })).not.toThrow(/hunter2/);
  }
  for (const DRIVE_URL of ['http://drive/?a=1', 'http://drive/#a']) {
    expect(() => load({ DRIVE_URL })).toThrow(/DRIVE_URL: must be an address without/);
  }
});

test('every problem is reported, without secret values', () => {
  const broken = () =>
    load({
      IMAP_HOST: 'imaps://hunter2',
      IMAP_PORT: '65536',
      SMTP_HOST: 'hunter2 --option',
      SMTP_PORT: 'hunter2',
      MAIL_ENCRYPTION_KEYS: `${encoded[0]},hunter2`,
      MAIL_TLS: 'hunter2',
      MAX_MESSAGE_BYTES: '0',
    });
  expect(broken).toThrow(/IMAP_HOST: must be a host name or an IP address/);
  expect(broken).toThrow(/IMAP_PORT: must be a whole number from 1 to 65535/);
  expect(broken).toThrow(/SMTP_HOST: must be a host name or an IP address/);
  expect(broken).toThrow(/SMTP_PORT: must be a whole number from 1 to 65535/);
  expect(broken).toThrow(/MAIL_ENCRYPTION_KEYS: must contain keys of 32 bytes in Base64/);
  expect(broken).toThrow(/MAIL_TLS: must be required or off/);
  expect(broken).toThrow(/MAX_MESSAGE_BYTES: must be a whole number from 1 to/);
  expect(broken).not.toThrow(/hunter2/);
  expect(broken).not.toThrow(new RegExp(encoded[0]?.replace(/[+/]/g, '.') ?? ''));

  const missing = () => load({ IMAP_HOST: undefined, MAIL_ENCRYPTION_KEYS: undefined });
  expect(missing).toThrow(/IMAP_HOST: is required/);
  expect(missing).toThrow(/MAIL_ENCRYPTION_KEYS: is required/);
});

test('a key that is too short, too long or not Base64 is refused', () => {
  for (const key of [
    randomBytes(31).toString('base64'),
    randomBytes(33).toString('base64'),
    randomBytes(32).toString('hex'),
    `${encoded[0]}!`,
    ',',
  ]) {
    expect(() => load({ MAIL_ENCRYPTION_KEYS: key })).toThrow(/MAIL_ENCRYPTION_KEYS: must contain/);
  }
});
