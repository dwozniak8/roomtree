// WARNING: an example only. The /token route signs a token for anyone who asks, without a login.
// Never deploy this server, and never let anyone but yourself reach it.
import { createServer } from 'node:http';
import { calculateJwkThumbprint, exportJWK, generateKeyPair, SignJWT } from 'jose';
import sirv from 'sirv';
import { assignMailboxes } from './mailboxes.js';

// The example page. Your own frontend has its own way to be served.
const servePage = sirv('page', { etag: true, maxAge: 0 });
const issuer = process.env.ISSUER ?? 'http://localhost:3710';

// Generated at every start, which signs everyone out. Keep your real key in a secret store.
const { publicKey, privateKey } = await generateKeyPair('ES256');
const jwk = await exportJWK(publicKey);
// The key ID lets Roomtree find a new key when you replace this one.
const kid = await calculateJwkThumbprint(jwk);
const keys = { keys: [{ ...jwk, kid, alg: 'ES256', use: 'sig' }] };

function issueToken({ user, room, role }) {
  return new SignJWT({ name: user, roomId: room, ...(role && { role }) })
    .setProtectedHeader({ alg: 'ES256', kid })
    .setIssuer(issuer)
    .setAudience('roomtree')
    .setSubject(user)
    .setIssuedAt()
    .setExpirationTime('15m')
    .sign(privateKey);
}

function send(response, statusCode, body) {
  if (response.headersSent) {
    response.destroy();
    return;
  }
  response.statusCode = statusCode;
  response.end(body);
}

const hosts = ['localhost:3710', '127.0.0.1:3710'];

async function route(request, response, url) {
  const { pathname, searchParams } = url;
  if (pathname === '/.well-known/jwks.json') {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(keys));
    return;
  }
  // A website that you visit can point its own name to this computer, and would then get tokens.
  if (!hosts.includes(request.headers.host)) {
    send(response, 421, 'Open http://localhost:3710/\n');
    return;
  }
  // Only for this example: anyone can get a token for any user, room and role. Your backend
  // takes the user from its own session and decides the room and role itself.
  const { user, room, role } = Object.fromEntries(searchParams);
  if (pathname === '/token' && user && room) {
    response.end(await issueToken({ user, room, role }));
    return;
  }
  if (pathname === '/token') {
    send(response, 400, 'Use /token?user=ada&room=acme&role=member\n');
    return;
  }
  if (pathname === '/mailboxes' && request.method === 'POST') {
    await assignMailboxes();
    send(response, 204);
    return;
  }
  servePage(request, response, () => send(response, 404, 'Not found\n'));
}

const server = createServer((request, response) => {
  let url;
  try {
    url = new URL(request.url, issuer);
  } catch {
    send(response, 400, 'The address cannot be parsed\n');
    return;
  }
  route(request, response, url).catch((error) => {
    console.error(error);
    send(response, 500, 'Internal error\n');
  });
});
// Listens on localhost unless HOST says otherwise; Compose sets it to 0.0.0.0.
server.listen(3710, process.env.HOST ?? '127.0.0.1');

process.on('SIGTERM', () => process.exit(0));
