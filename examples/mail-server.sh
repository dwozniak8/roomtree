#!/bin/bash
# Starts the mail server of the example. The first start generates every secret, and fills the
# mailboxes with a few messages.
set -euo pipefail
umask 022
domain=example.test
accounts=/tmp/docker-mailserver/postfix-accounts.cf

random() {
  openssl rand -hex 32
}

if [ ! -f /credentials/mail ]; then
  # For the sample backend, which assigns the mailboxes.
  key=$(random)
  {
    echo "SERVER_KEY=$key"
    for user in ada general office; do echo "${user^^}_PASSWORD=$(random)"; done
  } >/credentials/backend
  # For the mail service. A server key from SERVER_KEY_HASHES in your shell works as well.
  hash=$(printf %s "$key" | sha256sum | cut -d ' ' -f 1)
  {
    echo "MAIL_ENCRYPTION_KEYS=$(openssl rand -base64 32)"
    echo "SERVER_KEY_HASHES=\${SERVER_KEY_HASHES:+\$SERVER_KEY_HASHES,}$hash"
  } >/credentials/mail.new
  mv /credentials/mail.new /credentials/mail
fi

. /credentials/backend
if [ ! -f "$accounts" ]; then
  mkdir -p /tmp/docker-mailserver
  # Only once: when this file changes, the server reads its accounts again and refuses everyone meanwhile.
  for user in ada general office; do
    password="${user^^}_PASSWORD"
    echo "$user@$domain|$(doveadm pw -s SHA512-CRYPT -p "${!password}")"
  done >"$accounts.new"
  mv "$accounts.new" "$accounts"
fi
# It delivers only to its own mailboxes. Anyone who has signed in could write to the whole internet otherwise.
echo "submission/inet/smtpd_recipient_restrictions=reject_unauth_destination,permit_sasl_authenticated,reject" \
  >/tmp/docker-mailserver/postfix-master.cf
for user in ada general office; do
  if [ ! -d "/var/mail/$domain/$user" ]; then
    mkdir -p "/var/mail/$domain/$user"/{cur,new,tmp}
    cp "/messages/$user"/*.eml "/var/mail/$domain/$user/new/"
  fi
done
chown -R docker:docker "/var/mail/$domain"
exec dumb-init -- supervisord -c /etc/supervisor/supervisord.conf
