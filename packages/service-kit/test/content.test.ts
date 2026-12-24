import { expect, test } from 'vitest';
import { contentDisposition } from '../src/index.js';

test('a file name cannot break out of its header', () => {
  expect(contentDisposition('attachment', 'a.txt')).toBe(
    `attachment; filename="a.txt"; filename*=UTF-8''a.txt`,
  );
  expect(contentDisposition('inline', 'a"; b\\\r\nX: y')).toBe(
    `inline; filename="a_; b___X: y"; filename*=UTF-8''a%22%3B%20b%5C%0D%0AX%3A%20y`,
  );
  expect(contentDisposition('attachment', "zażółć (1)*'%41.txt")).toBe(
    `attachment; filename="za____ (1)*'_41.txt"; filename*=UTF-8''za%C5%BC%C3%B3%C5%82%C4%87%20%281%29%2A%27%2541.txt`,
  );
});
