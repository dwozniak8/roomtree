// Writes an email: a new one, an answer, or a message that is forwarded.
import { byId, el } from './dom.js';
import { dataOf, explain } from './session.js';

/** The message that is being written. */
let draft;

export function closeForm() {
  draft = undefined;
  byId('mail-form').hidden = true;
}

/** `kind` is `answers` or `forwards`, with the original. */
export function openForm(view, mailbox, original, kind) {
  // It stays the same until the result is known, so nothing is sent twice.
  draft = { view, mailbox, original, kind, clientId: crypto.randomUUID() };
  const form = byId('mail-form');
  form.reset();
  byId('mail-fields').disabled = false;
  byId('mail-form-title').textContent = `Message from ${mailbox.address}`;
  byId('mail-form-status').textContent = '';
  byId('mail-quote').textContent = '';
  if (original) {
    const isAnswer = kind === 'answers';
    const [sender] = original.replyTo.length ? original.replyTo : original.from;
    form.elements.to.value = isAnswer ? (sender?.address ?? '') : '';
    form.elements.subject.value = `${isAnswer ? 'Re' : 'Fwd'}: ${original.subject}`.slice(0, 200);
    byId('mail-quote').textContent = isAnswer
      ? 'The original is quoted below your text.'
      : 'The original and its attachments follow your text.';
  }
  form.hidden = false;
  byId('mail-form-title').focus();
  void showFiles(draft);
}

/** Offers the files of the open room. */
async function showFiles(mine) {
  const { room, session } = mine.view;
  byId('mail-files-title').textContent = `Files from ${room.name}`;
  const list = byId('mail-files');
  list.replaceChildren(el('p', { className: 'note', textContent: 'Loading' }));
  let shown;
  try {
    const { items } = await dataOf(
      session.start('mail-send').drive.GET('/v1/rooms/{id}/files', {
        params: { path: { id: room.id }, query: { limit: 20 } },
      }),
    );
    shown = items.map(({ id, name }) =>
      el('label', {}, el('input', { type: 'checkbox', name: 'file', value: id }), ` ${name}`),
    );
    if (!shown.length) {
      shown = [
        el('p', { className: 'note', textContent: 'None yet. The Drive tab can save two.' }),
      ];
    }
  } catch (error) {
    // The email can still be sent without files.
    shown = [el('p', { className: 'note', textContent: explain(error) })];
  }
  if (draft === mine) list.replaceChildren(...shown);
}

/** Your text is text, also in HTML. The original was cleaned, and mail cleans everything again. */
function toBody({ original, kind, clientId }, { to, subject, text }, files) {
  const body = {
    clientId,
    to: to
      .split(',')
      .map((address) => ({ address: address.trim() }))
      .filter(({ address }) => address),
    subject,
    text,
    // Only the references. Mail loads the files from drive, with the token of this person.
    attachments: files.map((id) => ({ type: 'drive.file', id })),
  };
  if (!original) return body;
  const [sender] = original.from;
  const intro = `${sender?.name || sender?.address || 'Somebody'} wrote:`;
  const quoted = (original.text ?? '').trim().replace(/^/gm, '> ');
  body[kind] = original.id;
  body.text = `${text}\n\n${intro}\n${quoted}`;
  if (original.html !== null) {
    // Not the result of `loadImages`: mail finds the images by their `cid:` addresses.
    const quote = `<p>${toHtml(intro)}</p><blockquote>${original.html}</blockquote>`;
    body.html = `<p>${toHtml(text).replaceAll('\n', '<br>')}</p>${quote}`;
  }
  return body;
}

const toHtml = (text) => el('p', { textContent: text }).innerHTML;

async function send(mine) {
  const status = byId('mail-form-status');
  const { mail } = mine.view.session.start('mail-send');
  const params = { path: { id: mine.mailbox.id } };
  for (;;) {
    const sent = await dataOf(
      mail.POST('/v1/mailboxes/{id}/messages', { params, body: mine.body }),
    );
    if (sent.state !== 'sending') return sent;
    if (draft === mine) status.textContent = 'An earlier request is still sending it';
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
}

function describe({ state, savedToSent, rejected }) {
  if (state === 'unknown') {
    return 'The connection was lost, and nobody knows whether it was sent. Look for an answer before you send it again.';
  }
  const refused = rejected.map(
    ({ address, reason }) => ` Not to ${address}: ${reason ?? 'refused'}.`,
  );
  return `Sent.${savedToSent === false ? ' The copy could not be saved.' : ''}${refused.join('')}`;
}

/** Your application can use the same steps with its own form. `onSent` loads the list again. */
export function prepareForm(onSent) {
  const [form, fields] = [byId('mail-form'), byId('mail-fields')];
  const [status, button] = [byId('mail-form-status'), form.querySelector('[type=submit]')];
  byId('mail-cancel').addEventListener('click', () => {
    closeForm();
    status.textContent = '';
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const mine = draft;
    if (!mine || button.disabled) return;
    // Repeated requests must be the same, so the fields cannot change until the result is known.
    const entries = new FormData(form);
    mine.body ??= toBody(mine, Object.fromEntries(entries), entries.getAll('file'));
    fields.disabled = true;
    button.disabled = true;
    status.textContent = 'Sending';
    try {
      const sent = await send(mine);
      if (draft !== mine) return;
      status.textContent = describe(sent);
      if (sent.state === 'unknown') {
        // Another click means that the person has decided to send it again.
        Object.assign(mine, { body: undefined, clientId: crypto.randomUUID(), isLost: false });
        fields.disabled = false;
        return;
      }
      closeForm();
      await onSent(mine.view);
    } catch (error) {
      if (draft !== mine) return;
      mine.isLost ||= error instanceof TypeError;
      if (mine.isLost) {
        status.textContent = `No answer, so it may have been sent. Send it again: that never makes it two. ${explain(error)}`;
        return;
      }
      // This request has sent nothing, so the text can be corrected.
      mine.body = undefined;
      fields.disabled = false;
      status.textContent = explain(error);
    } finally {
      button.disabled = false;
    }
  });
}
