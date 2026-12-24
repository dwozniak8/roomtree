// Shows the HTTP requests of an action next to it. Your application does not need this file.
import { el } from './dom.js';

/** The latest action of each place in the page. Older ones do not write there any more. */
const latest = new Map();

/** Starts to show the requests of one action in the element with `data-requests={place}`. */
export function showRequests(place, personName) {
  const container = document.querySelector(`[data-requests="${place}"]`);
  const action = {};
  if (container) latest.set(place, action);
  let count = 0;

  /** Shows a request, and returns a function that adds its answer. */
  function record(method, url, body = '') {
    if (latest.get(place) !== action) return () => {};
    const { pathname, search } = new URL(url);
    // An element is used again, so that it stays open while the page asks for news.
    const item = container.children[count] ?? container.appendChild(details());
    count += 1;
    while (container.children.length > count) container.lastChild.remove();
    const [title, text] = [item.querySelector('summary'), item.querySelector('pre')];
    const lines = [`${method} ${url}`, `Authorization: Bearer (the token of ${personName})`];
    if (body) lines.push('', body);
    return (status, answer) => {
      if (latest.get(place) !== action) return;
      setText(title, `${method} ${shorten(pathname + search)} → ${status}`);
      setText(text, [...lines, '', String(status), pretty(answer)].join('\n'));
    };
  }

  return {
    record,
    /** Give it to a client of the SDK as `fetch`. */
    async fetch(request) {
      const isJson = request.headers.get('content-type')?.includes('json');
      const body = isJson ? pretty(await request.clone().text()) : '';
      const answered = record(request.method, request.url, body);
      try {
        const response = await fetch(request);
        const isFile = response.headers.get('content-type') === 'application/octet-stream';
        const answer = await response.clone().arrayBuffer();
        answered(
          response.status,
          isFile ? `(${answer.byteLength} bytes)` : new TextDecoder().decode(answer),
        );
        return response;
      } catch (error) {
        answered('no answer', '');
        throw error;
      }
    },
  };
}

export function clearRequests() {
  for (const container of document.querySelectorAll('[data-requests]')) {
    // How the rooms were created stays visible for everyone.
    if (container.dataset.requests === 'setup') continue;
    container.replaceChildren();
    latest.delete(container.dataset.requests);
  }
}

const details = () => {
  const text = el('pre', { tabIndex: 0 });
  return el('details', { className: 'request' }, el('summary'), text);
};

const setText = (element, text) => {
  if (element.textContent !== text) element.textContent = text;
};

/** Long IDs hide what a request does. The full address is one click away. */
function shorten(path) {
  const short = path
    .replaceAll('%2C', ',')
    .replaceAll('%3A', ':')
    .replace(/([\da-f]{4})[\da-f]{4}-[\da-f-]{22,27}([\da-f]{4})/g, '$1…$2');
  return short.length > 80 ? `${short.slice(0, 79)}…` : short;
}

function pretty(text) {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}
