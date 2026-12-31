import { api } from './api.js';

// Event descriptions are HTML written by whoever created the event, so they are
// rebuilt from this list of tags with every attribute dropped, never inserted
// as markup. Tags not listed are unwrapped, and those in DROPPED lose their text.
const ALLOWED = new Set(['B', 'STRONG', 'I', 'EM', 'U', 'S', 'BR', 'P', 'DIV', 'UL', 'OL', 'LI']);
const DROPPED = new Set(['SCRIPT', 'STYLE', 'TITLE', 'TEMPLATE', 'NOSCRIPT', 'IFRAME', 'OBJECT', 'SVG', 'MATH']);
const OPENABLE = /^(https?:\/\/|mailto:)/i; // main.js only opens these
const URL_RE = /https?:\/\/[^\s<>"]+/g;
const MAX_URL_LABEL = 60;

function parse(html) {
  // Newlines count as line breaks in descriptions, except those that only
  // separate block tags.
  const block = '</?(?:p|div|ul|ol|li|br)\\b[^>]*>';
  const tidy = html
    .replace(new RegExp(`\\s*\\n\\s*(${block})`, 'gi'), '$1')
    .replace(new RegExp(`(${block})\\s*\\n\\s*`, 'gi'), '$1');
  return new DOMParser().parseFromString(tidy, 'text/html').body;
}

// Not an <a>: following a real link would navigate the app window.
function link(url, label) {
  const el = document.createElement('span');
  el.className = 'linklike';
  el.setAttribute('role', 'link');
  el.tabIndex = 0;
  el.title = url;
  el.textContent = label;
  el.onclick = () => api.openExternal(url);
  el.onkeydown = (e) => { if (e.key === 'Enter') api.openExternal(url); };
  return el;
}

function shortUrl(url) {
  const s = url.replace(/^(https?:\/\/(www\.)?|mailto:)/i, '').replace(/\/$/, '');
  return s.length > MAX_URL_LABEL ? `${s.slice(0, MAX_URL_LABEL - 1)}…` : s;
}

// Plain text with its web addresses made clickable.
export function linkify(text) {
  const out = document.createDocumentFragment();
  let last = 0;
  for (const m of text.matchAll(URL_RE)) {
    let url = m[0].replace(/[.,;:!?'\]]+$/, '');
    if (url.endsWith(')') && !url.includes('(')) url = url.slice(0, -1);
    out.append(text.slice(last, m.index), link(url, shortUrl(url)));
    last = m.index + url.length;
  }
  out.append(text.slice(last));
  return out;
}

export function renderHtml(html) {
  const copy = (from) => {
    const out = document.createDocumentFragment();
    for (const node of from.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) out.append(linkify(node.data));
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      const tag = node.tagName.toUpperCase();
      if (DROPPED.has(tag)) continue;
      const href = tag === 'A' ? (node.getAttribute('href') || '').trim() : '';
      if (OPENABLE.test(href)) {
        const label = node.textContent.trim();
        out.append(link(href, !label || OPENABLE.test(label) ? shortUrl(href) : label));
      } else if (ALLOWED.has(tag)) {
        const el = document.createElement(tag);
        el.append(copy(node));
        out.append(el);
      } else out.append(copy(node));
    }
    return out;
  };
  return copy(parse(html));
}

// Readable text for the editor's plain text box.
export function htmlToText(html) {
  let out = '';
  const newLine = () => { if (out && !out.endsWith('\n')) out += '\n'; };
  const walk = (from) => {
    for (const node of from.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) out += node.data;
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      const tag = node.tagName.toUpperCase();
      if (DROPPED.has(tag)) continue;
      if (tag === 'BR') { out += '\n'; continue; }
      const isBlock = ['P', 'DIV', 'UL', 'OL', 'LI'].includes(tag);
      if (isBlock) newLine();
      if (tag === 'LI') out += '- ';
      const start = out.length;
      walk(node);
      if (tag === 'A') {
        const href = (node.getAttribute('href') || '').trim();
        if (href && href !== out.slice(start).trim()) out += ` (${href})`;
      }
      if (isBlock) newLine();
    }
  };
  walk(parse(html));
  return out.replace(/\u00a0/g, ' ').trim();
}
