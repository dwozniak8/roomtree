import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { createSecrets } from '../src/secrets.js';

const [first, second] = [randomBytes(32), randomBytes(32)];

test('only the same mailbox and the same key give the password back', () => {
  const [id, other] = [randomUUID(), randomUUID()];
  const secrets = createSecrets([first]);
  const stored = secrets.encrypt('zażółć', id);
  expect(secrets.decrypt(stored, id)).toBe('zażółć');
  expect(secrets.decrypt(stored, id.toUpperCase())).toBe('zażółć');
  expect(secrets.decrypt(stored, other)).toBeNull();
  expect(createSecrets([second]).decrypt(stored, id)).toBeNull();
  expect(secrets.encrypt('zażółć', id)).not.toBe(stored);
  expect(stored).not.toContain(Buffer.from('zażółć').toString('base64').slice(0, 8));
});

test('a changed value is refused instead of giving another password', () => {
  const id = randomUUID();
  const secrets = createSecrets([first]);
  const stored = Buffer.from(secrets.encrypt('hunter2', id), 'base64');
  for (let index = 0; index < stored.length; index += 1) {
    const changed = Buffer.from(stored);
    changed[index] = (changed[index] ?? 0) ^ 1;
    expect(secrets.decrypt(changed.toString('base64'), id), `byte ${index}`).toBeNull();
  }
  // A shorter tag would be easier to guess.
  for (const length of [0, 11, 12, 20, stored.length - 1]) {
    expect(secrets.decrypt(stored.subarray(0, length).toString('base64'), id)).toBeNull();
  }
});

test('any key decrypts, and only the first one encrypts', () => {
  const id = randomUUID();
  const old = createSecrets([first]).encrypt('hunter2', id);
  const both = createSecrets([second, first]);
  expect(both.decrypt(old, id)).toBe('hunter2');
  expect(both.isCurrent(old, id)).toBe(false);
  const renewed = both.encrypt('hunter2', id);
  expect(both.isCurrent(renewed, id)).toBe(true);
  expect(createSecrets([second]).decrypt(renewed, id)).toBe('hunter2');
  expect(createSecrets([first]).decrypt(renewed, id)).toBeNull();
});

test('a fingerprint recognises the same text with any key, and only with a key', () => {
  const [old, current] = [randomBytes(32), randomBytes(32)];
  const fingerprint = createSecrets([old]).fingerprint('Hello');
  const renewed = createSecrets([current, old]);
  expect(renewed.matches(fingerprint, 'Hello')).toBe(true);
  expect(renewed.matches(fingerprint, 'Hello!')).toBe(false);
  expect(createSecrets([current]).matches(fingerprint, 'Hello')).toBe(false);
  expect(renewed.fingerprint('Hello')).not.toBe(fingerprint);
  // The key for the passwords is not used directly.
  expect(fingerprint).not.toBe(createHmac('sha256', old).update('Hello').digest('base64'));
});
