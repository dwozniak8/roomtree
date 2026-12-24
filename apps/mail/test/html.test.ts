/// <reference lib="dom" />
import { type Browser, chromium } from 'playwright-core';
import { afterAll, expect, test } from 'vitest';
import { cleanHtml } from '../src/parse.js';
import { ATTACKS } from './attacks.js';

// Uses the Chrome that is installed, as on the runners of GitHub, instead of downloading one.
const browser: Browser | undefined = await chromium.launch({ channel: 'chrome' }).catch((error) => {
  if (process.env.CI) throw error;
  console.warn('Google Chrome is not installed, so the tests in a browser are skipped');
  return undefined;
});
afterAll(() => browser?.close());

const ORIGIN = 'https://app.test/';

/** A page that opens HTML without the protection of a sandbox, and reports what that did. */
async function openPage() {
  const page = await (browser as Browser).newPage();
  page.setDefaultTimeout(2_000);
  let requests: string[] = [];
  await page.route('**', (route) => {
    const url = route.request().url();
    if (url === ORIGIN) return route.fulfill({ body: '', contentType: 'text/html' });
    requests.push(url);
    return route.abort();
  });
  // A script that runs becomes visible as a request.
  await page.addInitScript(() => {
    window.alert = () => void fetch('https://evil.test/alert').catch(() => {});
  });
  const display = async (html: string, way: 'page' | 'innerHTML' | 'raw') => {
    await page.goto(ORIGIN);
    requests = [];
    await page.evaluate(
      ([text = '', isPage]) => {
        if (isPage) {
          document.write(text);
          document.close();
        } else {
          // Parses the text a second time, where a mutation shows its effect.
          document.body.innerHTML = text;
          document.body.innerHTML = `${document.body.innerHTML}`;
        }
      },
      [html, way === 'innerHTML' ? '' : 'page'],
    );
    await page.waitForTimeout(100);
    const protocols = await page
      .evaluate(() => [...document.links].map((link) => new URL(link.href).protocol))
      .catch(() => ['navigated']);
    return { requests, protocols };
  };
  return { display, close: () => page.close() };
}

/** Opens each text on its own. */
async function displayAll(texts: string[], way: 'page' | 'innerHTML' | 'raw') {
  const results: Awaited<ReturnType<Awaited<ReturnType<typeof openPage>>['display']>>[] = [];
  const waiting = [...texts.entries()];
  const work = async () => {
    let page = await openPage();
    for (let next = waiting.pop(); next; next = waiting.pop()) {
      const [index, text] = next;
      results[index] = await page.display(text, way).catch(async (error) => {
        // An attack that was not cleaned can lead its page elsewhere again and again, so the next
        // one gets a new page. A cleaned one never does.
        if (way !== 'raw') throw error;
        await page.close();
        page = await openPage();
        return page.display(text, way);
      });
    }
    await page.close();
  };
  await Promise.all(Array.from({ length: 6 }, work));
  return results;
}

test.skipIf(!browser)(
  'known attacks run and load nothing in a real browser',
  async () => {
    // Proves that this test would notice an attack that succeeds.
    const raw = await displayAll(ATTACKS, 'raw');
    expect(raw.filter(({ requests }) => requests.length).length).toBeGreaterThan(60);

    // Also all of them in one message, where one can open what another closes.
    const attacks = [...ATTACKS, ATTACKS.join('\n'), ATTACKS.toReversed().join('')];
    const cleaned = attacks.map((attack) => cleanHtml(attack, false).html);
    for (const way of ['page', 'innerHTML'] as const) {
      const results = await displayAll(cleaned, way);
      for (const [index, { requests, protocols }] of results.entries()) {
        const shown = `${attacks[index]}\n${cleaned[index]}`;
        // The browser asks for `cid:` too, which leads nowhere.
        const loaded = requests.filter((url) => !url.startsWith('cid:'));
        expect(loaded, shown).toEqual([]);
        const wrong = protocols.filter((protocol) => !/^(https?|mailto|tel):$/.test(protocol));
        expect(wrong, shown).toEqual([]);
      }
    }
  },
  // About 10 seconds, but several minutes on a computer that is busy.
  400_000,
);

test('nothing outside the list is left', () => {
  for (const attack of [...ATTACKS, ATTACKS.join('\n')]) {
    const { html } = cleanHtml(attack, false);
    const tags = html.match(/<[a-z][^\s>/]*/gi) ?? [];
    for (const tag of tags) {
      expect(tag, attack).toMatch(/^<(a|p|div|img|ul|li|table|tbody|td|tr|span|br)$/);
    }
    // Text can mention them; an attribute cannot.
    const attributes = html.match(/(?<=<[^<>]*\s)[a-z-]+(?==")/gi) ?? [];
    for (const name of attributes) {
      expect(name, `${attack}\n${html}`).toMatch(
        /^(href|src|style|title|target|rel|width|height)$/,
      );
    }
    expect(html, attack).not.toMatch(/<[^>]*\b(url|expression|position|evil\.test\/x)\b/i);
  }
});

test('an ordinary message keeps its appearance', () => {
  const html = [
    '<table align="center" width="600" cellpadding="0" cellspacing="0" border="0" bgcolor="#ffffff">',
    '<tbody><tr><td colspan="2" valign="top" style="padding:10px 20px;color:#333333">',
    '<h1 style="font-family:Arial, \'Helvetica Neue\', sans-serif;font-size:1.5em">Zażółć</h1>',
    '<p style="margin:0 auto;border:1px solid rgb(1, 2, 3);text-align:center">a &lt;b&gt; &amp; c</p>',
    '<font color="red" face="Arial" size="2">x</font>',
    '</td></tr></tbody></table>',
  ].join('');
  const cleaned = cleanHtml(html, false);
  expect(cleaned.hasRemoteImages).toBe(false);
  expect(cleaned.html.replace(/;(?=")/g, '').replaceAll('&quot;', "'")).toBe(html);
});

test('a link opens in a new tab and does not tell where it was', () => {
  expect(cleanHtml('<a href="https://example.com/?a=1&amp;b=2">x</a>', false).html).toBe(
    '<a href="https://example.com/?a=1&amp;b=2" target="_blank" rel="noopener noreferrer nofollow">x</a>',
  );
  // It would lead into the application that displays the message.
  for (const href of ['/logout', 'x', '#x', '?x', '//example.com']) {
    expect(cleanHtml(`<a href="${href}">x</a>`, false).html, href).not.toContain('href');
  }
});

test('remote images are removed and reported, and kept only on request', () => {
  const remote = '<img src="https://example.com/a.png" alt="A" width="10">';
  const inside = '<img src="cid:logo@example.com" alt="B">';
  expect(cleanHtml(`<p>${remote}${inside}</p>`, false)).toEqual({
    html: '<p><img src="cid:logo@example.com" alt="B" /></p>',
    hasRemoteImages: true,
    contentIds: ['logo@example.com'],
  });
  const kept = cleanHtml(`<p>${remote}${inside}</p>`, true);
  expect(kept.html).toContain('src="https://example.com/a.png"');
  expect(kept.hasRemoteImages).toBe(true);
  expect(cleanHtml(inside, true).hasRemoteImages).toBe(false);
  for (const src of [
    '//example.com/a.png',
    '\\\\example.com\\a.png',
    'https:example.com/a.png',
    'ht\ntp://example.com/a.png',
    ' HTTP://example.com/a.png',
  ]) {
    expect(cleanHtml(`<img src="${src}">`, false), src).toEqual({
      html: '',
      hasRemoteImages: true,
      contentIds: [],
    });
    expect(cleanHtml(`<img src="${src}">`, true).html, src).toMatch(
      /^<img src="https?:\/\/example\.com\/a\.png" \/>$/,
    );
  }
  for (const src of ['a.png', '/a.png', 'data:image/png;base64,AA==', 'blob:x', 'file:///x']) {
    expect(cleanHtml(`<img src="${src}">`, true), src).toEqual({
      html: '',
      hasRemoteImages: false,
      contentIds: [],
    });
  }
});

test('elements inside each other end at a limit', () => {
  const { html } = cleanHtml(`${'<div>'.repeat(5_000)}text`, false);
  expect(html.split('<div>').length).toBeLessThanOrEqual(201);
});
