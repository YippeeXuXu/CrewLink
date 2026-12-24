import { createHash, randomBytes } from 'node:crypto';

export function check(ok, code = 'input') {
  if (!ok) throw Object.assign(new Error('team/' + code), { reason: code });
}
export const secret = () => randomBytes(32).toString('base64url');
export const hash = value => createHash('sha256').update(value).digest('hex');
export const plain = x => x !== null && typeof x === 'object' && !Array.isArray(x);
export function text(x, max = 60, optional = false) {
  check(typeof x === 'string' && !x.includes('\0') && x.length <= max && (optional || x.trim()));
  return x.trim();
}
export function key(x) {
  check(typeof x === 'string' && /^[a-zA-Z0-9_.:-]{1,256}$/.test(x));
  return x;
}
export function expiry(x) {
  check(Number.isSafeInteger(x) && x > Date.now() && x <= Date.now() + 366 * 86400000);
  return x;
}
export function cursor(x = 0) {
  check(Number.isSafeInteger(x) && x >= 0);
  return x;
}
export function page(name, rows, transform = row => row, bytes = 3000000) {
  let size = 0;
  const results = [];
  for (const row of rows) {
    const result = transform(row);
    size += Buffer.byteLength(JSON.stringify(result));
    if (results.length === 100 || (size > bytes && results.length)) return { [name]: results, more: true };
    results.push(result);
  }
  return { [name]: results, more: false };
}
