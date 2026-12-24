import { documentTypes, parseKind } from '../packages/shared/document-formats.js';
import { fork, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { DOC_PROTOCOL_VERSION, MAX_CONCURRENT_PARSES, WORKER_TIMEOUT_MS, WORKER_MAX_RSS_BYTES, MAX_ZIP_TOTAL_BYTES } from '../packages/core/contracts/doc-parser.mjs';
import { CrewLinkError } from '../packages/core/contracts/actor.mjs';

const kinds = new Set(['read-archive-entry', 'read-chat-markdown', 'text', 'png', 'zip-inventory', 'parse-text', 'validate-png', 'sleep',
  'business-table', 'delivery-table', 'compare-tables', 'parse-pdf-pages', 'parse-office-auto', 'parse-office-text', 'write-office', 'write-office-text', 'write-message-docx',
  ...Object.keys(documentTypes).map(parseKind)]);
const workerPath = fileURLToPath(new URL('./doc-worker-entry.mjs', import.meta.url));
export function sampleProcessRss(pid) {
  return new Promise((resolve, reject) => {
    if (!Number.isSafeInteger(pid) || pid <= 0) return reject(new Error('Invalid worker pid'));
    const windows = process.platform === 'win32';
    const command = windows ? 'tasklist.exe' : '/bin/ps';
    const args = windows ? ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'] : ['-o', 'rss=', '-p', String(pid)];
    execFile(command, args, { timeout: 1000, maxBuffer: 16384, env: {}, windowsHide: true }, (error, stdout) => {
      if (error) return reject(error);
      const kb = windows ? Number(stdout.trim().split('","').at(-1)?.replace(/[^0-9]/g, '')) : Number(stdout.trim());
      if (!Number.isFinite(kb) || kb <= 0) return reject(new Error('RSS unavailable'));
      resolve(kb * 1024);
    });
  });
}
/** A bounded, on-demand pool. Killing a worker evicts it; queued/next requests spawn a fresh process. */
export class DocWorkerHost {
  #utility; #entry; #timeout; #rssLimit; #sampleRss; #interval; #workers = new Set(); #queue = []; #closed = false;
  constructor({ utilityProcess, entryPath = workerPath, timeoutMs = WORKER_TIMEOUT_MS, rssLimitBytes = WORKER_MAX_RSS_BYTES, monitorIntervalMs = 250, sampleRss = sampleProcessRss } = {}) {
    for (const n of [timeoutMs, rssLimitBytes, monitorIntervalMs]) if (!Number.isSafeInteger(n) || n < 1) throw new TypeError('Invalid worker limit');
    this.#utility = utilityProcess; this.#entry = entryPath; this.#timeout = Math.min(timeoutMs, WORKER_TIMEOUT_MS); this.#rssLimit = Math.min(rssLimitBytes, WORKER_MAX_RSS_BYTES); this.#interval = monitorIntervalMs; this.#sampleRss = sampleRss;
  }
  get workerCount() { return this.#workers.size; }
  parse(input) {
    const invalid = () => Promise.reject(new CrewLinkError('doc/invalid-request'));
    if (!input || typeof input !== 'object' || Array.isArray(input) || ![Object.prototype, null].includes(Object.getPrototypeOf(input))
      || Object.keys(input).some(key => !['kind', 'data', 'filename', 'extension', 'options'].includes(key))) return invalid();
    const { kind, data, filename, extension, options } = input;
    if (this.#closed) return Promise.reject(new CrewLinkError('doc/host-closed'));
    if (!kinds.has(kind) || !(data instanceof Uint8Array) || data.byteLength > MAX_ZIP_TOTAL_BYTES) return Promise.reject(new CrewLinkError('doc/invalid-request'));
    if ((filename !== undefined && (typeof filename !== 'string' || filename.length > (kind === 'read-archive-entry' ? 4096 : 1024)))
      || (extension !== undefined && (typeof extension !== 'string' || extension.length > 16))
      || (options !== undefined && (!options || typeof options !== 'object' || Array.isArray(options) || ![Object.prototype, null].includes(Object.getPrototypeOf(options))
        || Object.entries(options).some(([key, value]) => !['maxOutputChars', 'maxInputBytes', 'maxPages', 'ms', 'offset', 'limit',
          ...(kind === 'delivery-table' ? ['sheetIndex', 'rowStart', 'columnStart'] : kind === 'compare-tables' ? ['split'] : [])].includes(key) || !Number.isSafeInteger(value) || value < 0 || (key === 'limit' && value === 0))))) {
      return Promise.reject(new CrewLinkError('doc/invalid-request'));
    }
    // Bound aggregate queued input rather than retaining arbitrary documents in the main process.
    if (this.#queue.length >= 16 || this.#queue.reduce((n, job) => n + job.request.data.byteLength, 0) + data.byteLength > MAX_ZIP_TOTAL_BYTES) return Promise.reject(new CrewLinkError('doc/queue-full'));
    return new Promise((resolve, reject) => {
      this.#queue.push({ request: { version: DOC_PROTOCOL_VERSION, id: randomUUID(), kind, data: Buffer.from(data), filename, extension, options: options === undefined ? undefined : { ...options } }, resolve, reject });
      this.#pump();
    });
  }
  #spawn() {
    const options = { env: { NODE_OPTIONS: '--max-old-space-size=256' }, execArgv: [], stdio: 'ignore' };
    const child = this.#utility ? this.#utility.fork(this.#entry, [], options) : fork(this.#entry, [], { ...options, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], execArgv: [], serialization: 'advanced' });
    let exitResolve;
    const slot = { child, job: null, dead: false, sampling: false, startedAt: Date.now(), misses: 0, exited: new Promise(resolve => { exitResolve = resolve; }) };
    this.#workers.add(slot);
    child.on('message', message => {
      if (slot.dead || !slot.job) return;
      if (message?.version !== DOC_PROTOCOL_VERSION || message.id !== slot.job.request.id || typeof message.ok !== 'boolean'
        || (!message.ok && (typeof message.error?.code !== 'string' || !/^doc\/[a-z-]+$/.test(message.error.code)))) return this.#kill(slot, 'doc/protocol-error');
      clearTimeout(slot.timer);
      const job = slot.job; slot.job = null;
      if (message.ok) job.resolve(message.result);
      else if (message.error.code === 'doc/ambiguous-edit') {
        const { candidates, total } = message.error;
        const hint = '找到 ' + total + ' 处匹配。请按位置或 occurrence 指定一处，全部替换需 replaceAll: true。候选位置（前 ' + candidates.length + ' 处）' + JSON.stringify(candidates);
        job.reject(Object.assign(new CrewLinkError(message.error.code, hint), { total, candidates }));
      } else job.reject(new CrewLinkError(message.error.code));
      this.#pump();
    });
    child.once('error', () => this.#kill(slot, 'doc/worker-error'));
    child.once('exit', () => {
      exitResolve(); clearInterval(slot.monitor);
      if (!slot.dead) this.#kill(slot, 'doc/worker-exited');
      this.#workers.delete(slot);
      this.#pump();
    });
    slot.monitor = setInterval(async () => {
      if (slot.dead || slot.sampling || !child.pid) return;
      slot.sampling = true;
      try {
        const rss = await this.#sampleRss(child.pid);
        if (!Number.isFinite(rss) || rss <= 0) throw new Error('RSS unavailable');
        slot.misses = 0;
        if (rss > this.#rssLimit) this.#kill(slot, 'doc/memory-limit');
      } catch {
        if (Date.now() - slot.startedAt >= 750 && ++slot.misses >= 3) this.#kill(slot, 'doc/rss-unavailable');
      }
      finally { slot.sampling = false; }
    }, this.#interval);
    slot.monitor.unref?.();
    return slot;
  }
  #kill(slot, code) {
    if (slot.dead) return;
    slot.dead = true;
    clearTimeout(slot.timer); clearInterval(slot.monitor);
    if (slot.job) { slot.job.reject(new CrewLinkError(code)); slot.job = null; }
    // Electron UtilityProcess.kill() sends SIGTERM on POSIX, which a parser can
    // ignore. Use its owned PID for an unconditional kill and still await exit.
    if (this.#utility) {
      const forceKill = () => {
        if (!slot.child.pid) return;
        try { process.kill(slot.child.pid, 'SIGKILL'); }
        catch (error) { if (error.code !== 'ESRCH') slot.child.kill(); }
      };
      if (slot.child.pid) forceKill();
      else slot.child.once('spawn', forceKill);
    } else slot.child.kill('SIGKILL');
    // Retain the slot until exit: even a slow kill must never create a third live worker.
  }
  #pump() {
    if (this.#closed) return;
    while (this.#queue.length) {
      let slot = [...this.#workers].find(worker => !worker.dead && !worker.job);
      if (!slot && this.#workers.size >= MAX_CONCURRENT_PARSES) return;
      if (!slot) {
        try { slot = this.#spawn(); }
        catch { this.#queue.shift().reject(new CrewLinkError('doc/spawn-failed')); continue; }
      }
      slot.job = this.#queue.shift();
      // Large tables are streamed to disk. Keep explicit shorter test/host deadlines.
      const duration = slot.job.request.kind === 'business-table' && this.#timeout === WORKER_TIMEOUT_MS ? 120_000 : this.#timeout;
      slot.timer = setTimeout(() => this.#kill(slot, 'doc/timeout'), duration);
      try {
        if (this.#utility) slot.child.postMessage(slot.job.request);
        else slot.child.send(slot.job.request, error => { if (error) this.#kill(slot, 'doc/send-failed'); });
      } catch { this.#kill(slot, 'doc/send-failed'); }
    }
  }
  async close() {
    this.#closed = true;
    for (const job of this.#queue.splice(0)) job.reject(new CrewLinkError('doc/host-closed'));
    const slots = [...this.#workers];
    for (const slot of slots) this.#kill(slot, 'doc/host-closed');
    await Promise.all(slots.map(slot => slot.exited));
  }
}
