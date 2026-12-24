export function searchPreviewText(text = '') {
  return text
    .split(/\r?\n/)
    .filter(line => !/^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(line))
    .join('\n')
    .replace(/^[ \t]*(?:(?:#{1,6}(?:[ \t]+|$))|(?:>[ \t]*))+/gm, '')
    .replace(/^[ \t]*[-*][ \t]*\[[ xX]\][ \t]*/gm, '')
    .replace(/(\p{Script=Han})(?:\*\*|__|~~|`+)[ \t]+(?=\p{Script=Han})/gu, '$1')
    .replace(/\*\*|__|~~|`+/g, '')
    .replace(/\|/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
