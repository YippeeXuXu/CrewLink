export const MAX_PAGE_CHARS = 500_000;

// Offsets count UTF-16 units, like String.slice. Never split a pair at a continuation.
export function textPage(body, { offset = 0, limit = MAX_PAGE_CHARS } = {}, totalChars = body.length) {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1)
    throw new RangeError('Invalid file range');
  let end = Math.min(body.length, offset + Math.min(limit, MAX_PAGE_CHARS));
  if (end < body.length && /[\uD800-\uDBFF]/.test(body[end - 1])) end += end === offset + 1 ? 1 : -1;
  const truncated = end < totalChars;
  return { truncated, totalChars, offset, nextOffset: truncated ? end : null, text: body.slice(offset, end) };
}

// The document worker also bounds JSON escaping and metadata on the wire.
export function workerTextPage(body, options, totalChars = body.length) {
  const page = textPage(body, options, totalChars);
  if (JSON.stringify(page).length <= MAX_PAGE_CHARS) return page;
  let low = 1, high = page.text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (JSON.stringify(page.text.slice(0, mid)).length <= MAX_PAGE_CHARS - 128) low = mid;
    else high = mid - 1;
  }
  return textPage(body, { offset: page.offset, limit: low }, totalChars);
}
