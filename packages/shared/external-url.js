// Shared character class fragment for bare links in prose. Explicit destinations may contain Han text.
export const bareUrlCjkDelimiters = String.raw`\p{Script=Han}\u3000-\u303f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65‘’“”…—`;

const sourceLinks = new RegExp([
  /\]\(\s*<?(https?:\/\/(?:[^\s<>()]|\([^\s<>()]*\))+)>?(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/.source,
  /<(https?:\/\/[^\s<>]+)>|`(https?:\/\/[^\s`]+)`/.source,
  String.raw`(https?://(?:[^\s<>\x60"'()\]${bareUrlCjkDelimiters}]|\([^\s<>()${bareUrlCjkDelimiters}]*\))+)`,
].join('|'),'giu');

// Preserve explicit destinations, including Chinese paths. Offsets include closing markup.
export function* proseLinks(text) {
  for (const match of text.matchAll(sourceLinks)) {
    const [whole, destination, angle, code, bare] = match;
    const url = destination ?? angle ?? code ?? bare.replace(/[.,;:!?]+$/, '');
    yield { url, destination: Boolean(destination), end: match.index + (bare ? url.length : whole.length) };
  }
}

export function safeExternalUrl(value) {
  if (typeof value !== 'string' || value.length > 8192 || !/^https?:\/\/[^/\\]/i.test(value) || /[\s\\\x00-\x1f\x7f]/u.test(value)) return '';
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && url.hostname && !url.username && !url.password && url.href.length <= 8192 ? url.href : '';
  } catch { return ''; }
}
