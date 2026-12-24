// stream is only used for bounded prefixes which may end inside a character.
export function decodeText(input, { stream = false } = {}) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const decode = encoding => new TextDecoder(encoding, { fatal: true }).decode(bytes, { stream });
  let text;
  if (bytes[0] === 0xff && bytes[1] === 0xfe) text = decode('utf-16le');
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) text = decode('utf-16be');
  else {
    try { text = decode('utf-8'); }
    catch { text = decode('gb18030'); }
  }
  if (/[\x00-\x08\x0e-\x1f\x7f]/u.test(text)) throw new TypeError('Binary content');
  return text;
}
