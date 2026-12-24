import { isProtectedPath } from './protected-path.js';
import { parseKind, textExtension } from './document-formats.js';
const formatPattern = /^\.(?:md|markdown|txt|csv|tsv|png|jpe?g|webp|gif|bmp)$/i;
export const DELIVERY_TAGS = Object.freeze([
  'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'ul', 'ol', 'li',
  'strong', 'em', 'del', 'code', 'pre', 'br', 'hr', 'a', 'table', 'thead', 'tbody', 'tr', 'th', 'td',
]);
export function deliveryFormat(name) {
  const ext = /\.[a-z0-9]+$/i.exec(name)?.[0].toLowerCase();
  return ext && (parseKind(ext) || textExtension.test(ext) || formatPattern.test(ext)) ? ext.slice(1) : '';
}
// A path from a directory listing may contain nonportable names. Keep the stricter rule for free text.
export const isProjectReference = value => typeof value === 'string' && value.length <= 4096
  && !/[\\\x00-\x1f\x7f-\x9f]/u.test(value)
  && value.split('/').every(part => part && part !== '.' && part !== '..')
  && Boolean(deliveryFormat(value));
const isPortableReference = value => typeof value === 'string' && value.length <= 4096
  && !/[\\<>:"|?*\x00-\x1f\x7f-\x9f]/u.test(value)
  && value.split('/').every(part => part && !/[. ]$/.test(part) && !/^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(part))
  && Boolean(deliveryFormat(value));

export function projectDeliveryPaths(text) {
  const paths = new Set();
  const source = String(text ?? '');
  const add = path => { if (paths.size < 200 && isPortableReference(path) && !isProtectedPath(path)) paths.add(path); };
  // Quoted paths and Markdown links preserve spaces. Bare paths end at punctuation or whitespace.
  const mentions = /\x60([^\x60\r\n]+)\x60|\]\(<([^>\r\n]+)>\)|\]\(([^)\r\n]+)\)|(?:^|[\s：:（(「【，。；、！])([^\s\x60<>"：:（(「【，。；、！》）)】」\]]+)/gu;
  for (const [, code, enclosed, link, bare] of source.matchAll(mentions)) {
    if (code || enclosed) { add((code ?? enclosed).trim()); continue; }
    if (link) {
      let decoded = link;
      try { decoded = decodeURIComponent(link); } catch { /* Keep the literal path. */ }
      add(decoded.trim());
      continue;
    }
    add(bare.replace(/[.,;!?]+$/, ''));
  }
  return [...paths];
}

// Paths from a local employee's successful tool receipts survive even when
// their reply uses a short filename or contains no Markdown link.
export function deliveredPaths(message) {
  // Private conversations have no project root. A path in their text must
  // never turn an expired local receipt into a project-file action.
  if (message.roomId?.startsWith('private:') || message.role !== 'assistant' || !message.authorPrincipalId?.startsWith('local:')) return [];
  const paths = new Set(message.deliveryPaths ?? []);
  const local = new Set();
  for (const step of message.process ?? []) {
    if (step.toolName === 'write_local_file' && step.fileReceipt?.relPath) local.add(step.fileReceipt.relPath);
    const path = step.result?.details?.relPath;
    if (['write_project_file','create_deliverable','edit_project_file'].includes(step.toolName)
        && !step.isError && step.outcome !== 'failed' && isProjectReference(path)) paths.add(path);
  }
  for (const file of message.projectReferences ?? []) if (isProjectReference(file.relPath)) paths.add(file.relPath);
  // Only legacy messages lack an explicit answer about checked project paths.
  if (!message.projectReferences && !message.deliveryPaths)
    for (const path of projectDeliveryPaths(message.text)) if (path.startsWith('deliverables/') && !local.has(path)) paths.add(path);
  return [...paths];
}
