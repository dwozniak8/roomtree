import { randomBytes } from 'node:crypto';
import { connect } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { GenericContainer, Wait } from 'testcontainers';
import type { TestProject } from 'vitest/node';

export interface TestMailServer {
  host: string;
  /** Starts without TLS and offers `STARTTLS`. */
  port: number;
  /** Uses TLS from the start. */
  tlsPort: number;
  /** For outgoing mail, with `STARTTLS`. */
  smtpPort: number;
  /** For outgoing mail, with TLS from the start. */
  smtpTlsPort: number;
  /** The authority that signed the certificate of the server. */
  ca: string;
  /**
   * Opens every mailbox. One that nobody has used yet is empty. All of them can send to each other,
   * except to those that start with `nobody`.
   */
  password: string;
}

export interface OtherMailServer {
  host: string;
  port: number;
  smtpPort: number;
  username: string;
  password: string;
}

declare module 'vitest' {
  export interface ProvidedContext {
    /** docker-mailserver, the server of the example. */
    mail: TestMailServer;
    /** Stalwart, a second product, for a smaller set of tests. */
    otherMail: OtherMailServer;
  }
}

const PREPARE = `
set -eu
config=/tmp/docker-mailserver
mkdir -p $config /certs
cd /certs
key="ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes"
openssl req -x509 -newkey $key -days 2 -keyout ca.key -out ca.pem -subj "/CN=Test CA" 2>/dev/null
openssl req -newkey $key -keyout key.pem -out request.pem -subj "/CN=localhost" 2>/dev/null
echo "subjectAltName=DNS:localhost,IP:127.0.0.1" >names
openssl x509 -req -in request.pem -CA ca.pem -CAkey ca.key -days 2 -extfile names -out cert.pem 2>/dev/null
echo "first@example.test|{PLAIN}$MAIL_PASSWORD" >$config/postfix-accounts.cf
cat >$config/dovecot.cf <<END
passdb static {
  password = $MAIL_PASSWORD
}
userdb static {
  fields {
    uid = docker
    gid = docker
    home = /var/mail/%{user | domain}/%{user | username}/home
  }
}
# Otherwise each wrong password makes the next one slower, for all test files together.
service anvil {
  unix_listener anvil-auth-penalty {
    mode = 0
  }
}
END
echo '/^nobody/ REJECT There is no such mailbox' >$config/refused
# Anyone who has signed in could send to the whole internet otherwise.
for port in submission submissions; do
  echo "$port/inet/smtpd_recipient_restrictions=\\$recipient_rules"
done >$config/postfix-master.cf
cat >$config/postfix-main.cf <<END
smtpd_client_connection_count_limit = 0
recipient_rules = check_recipient_access pcre:$config/refused, reject_unauth_destination, permit_sasl_authenticated, reject
END
exec dumb-init -- supervisord -c /etc/supervisor/supervisord.conf
`;

const OFF = [
  'QUOTAS',
  'AMAVIS',
  'SPAMASSASSIN',
  'OPENDKIM',
  'OPENDMARC',
  'POLICYD_SPF',
  'UPDATE_CHECK',
];

async function startMailServer(password: string) {
  // The version of examples/compose.yaml.
  const container = await new GenericContainer('mailserver/docker-mailserver:17.0.0')
    .withHostname('mail.example.test')
    .withEnvironment({
      ...Object.fromEntries(OFF.map((name) => [`ENABLE_${name}`, '0'])),
      SSL_TYPE: 'manual',
      SSL_CERT_PATH: '/certs/cert.pem',
      SSL_KEY_PATH: '/certs/key.pem',
      MAIL_PASSWORD: password,
    })
    .withEntrypoint(['sh', '-c', PREPARE])
    .withExposedPorts(143, 465, 587, 993)
    .withWaitStrategy(Wait.forLogMessage(/Dovecot .* starting up/))
    .start();
  const ca = (await container.exec(['cat', '/certs/ca.pem'])).output;
  return { container, ca };
}

// The first process only waits for its configuration, until it is stopped.
const CONFIGURE_THEN_RUN = `
STALWART_RECOVERY_MODE=1 stalwart --config /etc/stalwart/config.json &
echo $! >/tmp/pid
wait
exec stalwart --config /etc/stalwart/config.json
`;

async function startOtherServer(password: string) {
  const admin = randomBytes(16).toString('hex');
  const container = await new GenericContainer('stalwartlabs/stalwart:v1.3.2')
    .withCopyContentToContainer([
      {
        content: '{"@type":"RocksDb","path":"/var/lib/stalwart/"}',
        target: '/etc/stalwart/config.json',
      },
    ])
    .withEnvironment({ STALWART_RECOVERY_ADMIN: `admin:${admin}` })
    .withEntrypoint(['sh', '-c', CONFIGURE_THEN_RUN])
    .withExposedPorts(143, 587, 8080)
    .withWaitStrategy(Wait.forLogMessage(/listener started/))
    .start();
  const credentials = { 0: { '@type': 'Password', secret: password } };
  const calls = [
    ['x:Domain/set', { create: { domain: { name: 'example.test' } } }],
    [
      'x:NetworkListener/set',
      {
        create: {
          imap: { name: 'imap', bind: { '[::]:143': true }, protocol: 'imap' },
          smtp: { name: 'submission', bind: { '[::]:587': true }, protocol: 'smtp' },
        },
      },
    ],
    // Without the headers it finds no message by its Message-ID.
    ['x:Search/set', { update: { singleton: { 'indexEmailFields/headers': true } } }],
    ['x:Imap/set', { update: { singleton: { allowPlainTextAuth: true } } }],
    // Without TLS it would offer no login.
    [
      'x:MtaStageAuth/set',
      { update: { singleton: { saslMechanisms: { else: '[plain, login]' } } } },
    ],
    [
      'x:Account/set',
      { create: { ada: { '@type': 'User', name: 'ada', domainId: '#domain', credentials } } },
    ],
  ];
  const response = await fetch(
    `http://${container.getHost()}:${container.getMappedPort(8080)}/jmap`,
    {
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from(`admin:${admin}`).toString('base64')}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        using: ['urn:ietf:params:jmap:core', 'urn:stalwart:jmap'],
        methodCalls: calls.map(([name, input], index) => [name, input, String(index)]),
      }),
    },
  );
  const answer = await response.text();
  if (!response.ok || /"not(Created|Updated)"/.test(answer)) throw new Error(answer);
  await container.exec(['sh', '-c', 'kill $(cat /tmp/pid)']);
  await waitForGreeting(container.getHost(), container.getMappedPort(143));
  return container;
}

/** Docker accepts connections to a published port before the server listens on it. */
async function waitForGreeting(host: string, port: number): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const socket = connect(port, host);
    socket.setTimeout(1_000, () => socket.destroy());
    try {
      for await (const _greeting of socket) return;
    } catch {
      // Not listening yet.
    }
    await sleep(100);
  }
  throw new Error('The second mail server does not answer');
}

export default async function setup(project: TestProject) {
  const password = randomBytes(16).toString('hex');
  const [{ container, ca }, other] = await Promise.all([
    startMailServer(password),
    startOtherServer(password),
  ]);
  project.provide('mail', {
    // The name in the certificate.
    host: 'localhost',
    port: container.getMappedPort(143),
    tlsPort: container.getMappedPort(993),
    smtpPort: container.getMappedPort(587),
    smtpTlsPort: container.getMappedPort(465),
    ca,
    password,
  });
  project.provide('otherMail', {
    host: other.getHost(),
    port: other.getMappedPort(143),
    smtpPort: other.getMappedPort(587),
    username: 'ada@example.test',
    password,
  });
  return async () => {
    await Promise.all([container.stop(), other.stop()]);
  };
}
