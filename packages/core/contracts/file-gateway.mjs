import { CrewLinkError } from './actor.mjs';

function relativePath(value) {
  if (typeof value !== 'string' || !value || value.length > 4096 || /[\x00-\x1f\x7f-\x9f]/u.test(value)
    || /^[a-z]:[\\/]/i.test(value)) throw new CrewLinkError('file/unsafe-path');
  const parts = value.replaceAll('\\', '/').split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) throw new CrewLinkError('file/unsafe-path');
  return parts.join('/');
}

// Existing POSIX entries need containment checks, but do not need portable names.
export function validateRelativeReadPath(value, platform = process.platform) {
  return platform === 'win32' ? validateRelativeDeliverablePath(value) : relativePath(value);
}

export function validateRelativeDeliverablePath(value) {
  const rel = relativePath(value);
  if (/[<>:"|?*]/.test(rel) || rel.split('/').some(part => /[. ]$/.test(part)
    || /^(CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(part))) throw new CrewLinkError('file/unsafe-path');
  return rel;
}
/** All commit AND revoke operations for a project must use this shared instance.
 * Callbacks must re-check current authority inside the queue before filesystem changes.
 * Physical symlink containment must additionally be checked by the file gateway. */
export class ProjectFileAuthSerializer {
  #tails = new Map();
  #barrier = Promise.resolve();
  #readers = new Map();
  // Consecutive reads share the previous barrier. Every writer or revocation
  // closes the batch and waits for ALL readers, including rejected operations.
  run(projectId, operation, { readOnly = false } = {}) {
    if (typeof projectId !== 'string' || !projectId || typeof operation !== 'function') return Promise.reject(new TypeError('projectId and operation are required'));
    const previous = this.#tails.get(projectId) ?? this.#barrier;
    let batch = this.#readers.get(projectId);
    if (!readOnly) this.#readers.delete(projectId);
    else if (!batch || batch.count >= 4) {
      batch = { start: previous, count: 0 };
      this.#readers.set(projectId, batch);
    }
    const result = (readOnly ? batch.start : previous).then(operation);
    const settled = result.then(() => {}, () => {});
    const tail = readOnly && batch.count++ ? Promise.all([previous, settled]).then(() => {}) : settled;
    this.#tails.set(projectId, tail);
    void tail.then(() => {
      if (this.#tails.get(projectId) !== tail) return;
      this.#tails.delete(projectId);
      this.#readers.delete(projectId);
    });
    return result;
  }
  // Order a global revocation after already queued decisions and before any new file work.
  runAll(operation) {
    const result = Promise.all([this.#barrier, ...this.#tails.values()]).then(operation);
    this.#tails.clear();
    this.#readers.clear();
    this.#barrier = result.catch(() => {});
    return result;
  }
  async drain() { await Promise.all([this.#barrier, ...this.#tails.values()]); }
}
