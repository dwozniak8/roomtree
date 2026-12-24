import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';

/** How long a link can be used. */
export const LINK_LIFETIME_MS = 60 * 60 * 1000;

export interface LinkClaims {
  fileId: string;
  /** Whose access is checked when the link is used. Null for the server key. */
  userId: string | null;
  kind: 'download' | 'inline';
  /** Whole seconds. */
  expiresAt: Date;
}

export interface Links {
  sign(claims: LinkClaims): string;
  /** Null when the link is changed, expired or signed with another key. */
  verify(link: string): LinkClaims | null;
}

// The user ID comes last because it can contain anything.
const CLAIMS = /^(download|inline)\.(\d{1,12})\.([0-9a-f-]{36})(?:\.(.+))?$/s;

/**
 * Creates links to the content of files. The key is derived from the secret of the storage: whoever
 * knows that one can read the files anyway.
 */
export function createLinks(publicUrl: string, secret: string): Links {
  const key = Buffer.from(hkdfSync('sha256', secret, '', 'roomtree drive links', 32));
  const signature = (payload: string) => createHmac('sha256', key).update(payload).digest();
  const base = `${publicUrl.replace(/\/+$/, '')}/v1/content/`;
  return {
    sign({ fileId, userId, kind, expiresAt }) {
      const parts = [kind, Math.floor(expiresAt.getTime() / 1000), fileId];
      const text = [...parts, ...(userId === null ? [] : [userId])].join('.');
      const payload = Buffer.from(text).toString('base64url');
      return `${base}${payload}.${signature(payload).toString('base64url')}`;
    },
    verify(link) {
      const [payload = '', given = '', ...rest] = link.split('.');
      const actual = Buffer.from(given, 'base64url');
      const expected = signature(payload);
      if (rest.length || actual.length !== expected.length) return null;
      if (!timingSafeEqual(actual, expected)) return null;
      const claims = CLAIMS.exec(Buffer.from(payload, 'base64url').toString());
      if (!claims) return null;
      const [, kind, seconds, fileId = '', userId = null] = claims;
      const expiresAt = new Date(Number(seconds) * 1000);
      if (expiresAt.getTime() <= Date.now()) return null;
      return { fileId, userId, kind: kind as LinkClaims['kind'], expiresAt };
    },
  };
}
