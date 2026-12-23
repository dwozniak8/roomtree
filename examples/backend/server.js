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

const server = createServer(async (request, response) => {
  const { pathname, searchParams } = new URL(request.url, issuer);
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
  response.statusCode = pathname === '/token' ? 400 : 404;
  response.end('Use /token?user=ada&room=acme&role=member\n');
});
server.listen(4000);

process.on('SIGTERM', () => process.exit(0));
