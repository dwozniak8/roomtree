// An example only. The /token route signs a token for anyone who asks, so do not deploy this server.
import { createServer } from 'node:http';
import { calculateJwkThumbprint, exportJWK, generateKeyPair, SignJWT } from 'jose';

const issuer = process.env.ISSUER ?? 'http://localhost:4000';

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

async function route(response, url) {
  const { pathname, searchParams } = url;
  if (pathname === '/.well-known/jwks.json') {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(keys));
    return;
  }
  // Only for this example: anyone can get a token for any user, room and role. Your backend
  // takes the user from its own session and decides the room and role itself.
  const { user, room, role } = Object.fromEntries(searchParams);
  if (pathname === '/token' && user && room) {
    response.end(await issueToken({ user, room, role }));
    return;
  }
  send(response, pathname === '/token' ? 400 : 404, 'Use /token?user=ada&room=acme&role=member\n');
}

const server = createServer((request, response) => {
  let url;
  try {
    url = new URL(request.url, issuer);
  } catch {
    send(response, 400, 'The address cannot be parsed\n');
    return;
  }
  route(response, url).catch((error) => {
    console.error(error);
    send(response, 500, 'Internal error\n');
  });
});
// Only this container's network reaches the server. Outside Docker it listens on localhost.
server.listen(4000, process.env.HOST ?? '127.0.0.1');

process.on('SIGTERM', () => process.exit(0));
