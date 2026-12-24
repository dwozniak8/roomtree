// Mail: the mailboxes that a person can open, and one message in a sandboxed frame.
import { byId, el } from './dom.js';
import { dataOf, explain } from './session.js';

let assigning;
/** In your application, your server assigns a mailbox when it creates an account. */
function assignOnce() {
  assigning ??= fetch('/mailboxes', { method: 'POST' })
    .then(({ ok }) => {
      if (!ok) throw new Error('Mail is not ready yet');
    })
    .catch((error) => {
      assigning = undefined;
      throw error;
    });
  return assigning;
}

export function closeMessage() {
  byId('mailboxes').replaceChildren();
  byId('mail-message').hidden = true;
  byId('mail-content').replaceChildren();
}

/** Shows the latest messages of every mailbox that this person can open. */
export async function refreshMail(view) {
  await assignOnce();
  const { mail } = view.session.start('mail');
  const { items: mailboxes } = await dataOf(mail.GET('/v1/mailboxes'));
  const lists = await Promise.all(
    mailboxes.map(async (mailbox) => {
      const query = { folder: 'INBOX', limit: 20 };
      const params = { path: { id: mailbox.id }, query };
      const { items } = await dataOf(mail.GET('/v1/mailboxes/{id}/messages', { params }));
      return { mailbox, items };
    }),
  );
  if (view.isOver) return;
  const ids = lists.flatMap(({ items }) => items.map(({ id }) => id)).join();
  const container = byId('mailboxes');
  // The same messages as before, so that nobody loses the focus.
  if (container.childElementCount && container.dataset.ids === ids) return;
  container.dataset.ids = ids;
  container.replaceChildren(
    ...lists.map(({ mailbox, items }) => mailboxItem(view, mailbox, items)),
  );
  if (!lists.length) container.append(el('li', { textContent: 'No mailbox for this person' }));
}

function mailboxItem(view, { name, address, userId }, items) {
  const owner = userId ? 'only for this person' : 'shared by the room';
  const messages = items.map((message) => {
    const { from, subject } = message;
    const button = el(
      'button',
      { type: 'button', className: 'letter' },
      el('span', { textContent: from[0]?.name || from[0]?.address || 'Unknown' }),
      el('b', { textContent: subject || '(no subject)' }),
    );
    button.addEventListener('click', () => openMessage(view, message));
    return el('li', {}, button);
  });
  const title = el(
    'h3',
    {},
    name ?? address,
    ' ',
    el('small', { textContent: `${address}, ${owner}` }),
  );
  return el('li', {}, title, el('ul', {}, ...messages));
}

/** The message that was opened last. An earlier one may still be loading. */
let latest;

async function openMessage(view, { mailboxId: id, id: messageId }) {
  latest = messageId;
  const status = byId('mail-status');
  status.textContent = '';
  try {
    const { mail } = view.session.start('mail-message');
    const params = { path: { id, messageId } };
    const message = await dataOf(mail.GET('/v1/mailboxes/{id}/messages/{messageId}', { params }));
    const html = await mail.loadImages(message);
    if (!view.isOver && latest === messageId) showMessage(view, message, html);
  } catch (error) {
    if (!view.isOver && latest === messageId) status.textContent = explain(error);
  }
}

function showMessage(view, message, html) {
  const { subject, from, text, hasRemoteImages, attachments } = message;
  byId('mail-subject').textContent = subject || '(no subject)';
  byId('mail-from').textContent = from
    .map(({ name, address }) => `${name} <${address}>`)
    .join(', ');
  byId('mail-note').textContent = hasRemoteImages
    ? 'Mail has removed an image from the internet. It would have told the sender that you read this.'
    : '';
  byId('mail-content').replaceChildren(
    html === null ? el('pre', { textContent: text ?? '', tabIndex: 0 }) : frame(html),
  );
  byId('mail-attachments').replaceChildren(
    ...attachments
      .filter(({ contentId }) => !contentId)
      .map((attachment) => attachmentItem(view, message, attachment)),
  );
  byId('mail-message').hidden = false;
  byId('mail-subject').focus();
}

/**
 * Mail has cleaned the HTML, but it is still from a stranger. It never goes into this page itself:
 * without `allow-scripts` and `allow-same-origin`, the frame runs nothing and reaches nothing here.
 */
function frame(html) {
  const iframe = el('iframe', { title: 'Text of the message' });
  iframe.setAttribute('sandbox', 'allow-popups allow-popups-to-escape-sandbox');
  iframe.srcdoc = `<!doctype html><meta charset="utf-8"><meta name="color-scheme" content="light">${html}`;
  return iframe;
}

/** The request needs the token, so a plain link is not enough. */
function attachmentItem(view, { mailboxId: id, id: messageId }, { id: partId, name }) {
  const button = el('button', {
    type: 'button',
    className: 'link',
    textContent: `Download ${name}`,
  });
  button.addEventListener('click', async () => {
    const status = byId('mail-status');
    try {
      const content = await dataOf(
        view.session
          .start('')
          .mail.GET('/v1/mailboxes/{id}/messages/{messageId}/attachments/{partId}', {
            params: { path: { id, messageId, partId } },
            parseAs: 'blob',
          }),
      );
      const href = URL.createObjectURL(content);
      el('a', { href, download: name }).click();
      setTimeout(() => URL.revokeObjectURL(href), 60_000);
      status.textContent = '';
    } catch (error) {
      status.textContent = explain(error);
    }
  });
  return el('li', {}, button);
}
