export const byId = (id) => document.getElementById(id);

/** Creates an element. Text goes in as text, never as HTML, because other people wrote it. */
export function el(tag, properties = {}, ...children) {
  const element = Object.assign(document.createElement(tag), properties);
  element.append(...children);
  return element;
}
