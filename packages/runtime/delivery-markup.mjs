import { CrewLinkError } from './shared.mjs';
import { DELIVERY_TAGS } from '../shared/delivery-reference.js';
export { DELIVERY_TAGS };
const tags = new Set(DELIVERY_TAGS);
const leafTags = new Set(['br', 'hr']);
const blockTags = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'ul', 'ol', 'li', 'pre', 'tr']);
export const escapeMarkup = text => text.replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char]);

function httpsLink(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : '';
  } catch { return ''; }
}

export function parseDeliveryMarkup(tokens) {
  const fail = () => { throw new CrewLinkError('delivery/invalid-markup'); };
  if (!Array.isArray(tokens) || tokens.length > 16000) fail();
  const root = { tag: 'root', children: [] }, stack = [root];
  let chars = 0;
  for (const token of tokens) {
    if (!token || typeof token !== 'object') fail();
    const { close, tag, value } = token;
    if (value !== undefined && typeof value !== 'string') fail();
    chars += value?.length ?? 0;
    if (chars > 180000) fail();
    if (tag === 'text' && close !== true) {
      if (value) stack.at(-1).children.push(value);
    } else if (!tags.has(tag)) fail();
    else if (close === true) {
      if (stack.length < 2 || stack.at(-1).tag !== tag) fail();
      stack.pop();
    } else {
      const node = { tag, children: [], ...(tag === 'a' && value ? { href: httpsLink(value) } : {}) };
      stack.at(-1).children.push(node);
      if (!leafTags.has(tag)) {
        if (stack.length >= 40) fail();
        stack.push(node);
      }
    }
  }
  if (stack.length !== 1) fail();
  return root;
}

export function deliveryHTML(node) {
  if (typeof node === 'string') return escapeMarkup(node);
  const body = node.children.map(deliveryHTML).join('');
  if (node.tag === 'root') return body;
  const href = node.href ? ` href="${escapeMarkup(node.href)}"` : '';
  return leafTags.has(node.tag) ? `<${node.tag}>` : `<${node.tag}${href}>${body}</${node.tag}>`;
}

export function deliveryText(node) {
  if (typeof node === 'string') return node;
  const body = node.children.map(deliveryText).join('');
  if (node.tag === 'td' || node.tag === 'th') return body + '\t';
  if (node.tag === 'br' || node.tag === 'hr') return '\n';
  if (node.tag === 'li') return '• ' + body + '\n';
  return blockTags.has(node.tag) ? body + '\n' : body;
}

export function deliveryPrintHTML(body) {
  return `<!DOCTYPE html><html lang="zh-CN"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<style>
html { color: #1b232e; font: 12pt/1.6 system-ui, "PingFang SC", "Microsoft YaHei", sans-serif; overflow-wrap: anywhere; }
@page { size: A4; margin: 18mm; }
p { white-space: pre-line; margin-block: .6em; }
h1,h2,h3,h4,h5,h6 { break-after: avoid; line-height: 1.27; }
blockquote { border-inline-start: 2px solid #abb5bf; padding-inline-start: 1em; margin-inline: 0; }
table { border-collapse: collapse; width: 100%; table-layout: fixed; }
th, td { border: 1px solid #abb5bf; padding: .3em .5em; vertical-align: top; }
thead { display: table-header-group; }
tr { break-inside: avoid; }
pre { white-space: pre-wrap; }
a { color: #244c90; }
</style><body>${body}</body></html>`;
}
