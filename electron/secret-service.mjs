import { mkdirSync, readFileSync, writeFileSync, renameSync, chmodSync, lstatSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

const validName = name => typeof name === 'string' && /^[a-z][a-z0-9._-]{0,63}$/i.test(name);
export class SecretService {
  #file; #backend; #records; #revision = 0;
  get revision() { return this.#revision; }
  constructor({ filePath, backend }) {
    if (!filePath || !backend) throw new TypeError('filePath and safeStorage backend are required');
    this.#file = filePath; this.#backend = backend;
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    try {
      if (lstatSync(filePath).isSymbolicLink()) throw new Error('Secret store must not be a symlink');
      const data = JSON.parse(readFileSync(filePath, 'utf8'));
      if (data.version !== 1 || !data.secrets || Array.isArray(data.secrets) || typeof data.secrets !== 'object') throw new Error('Invalid secret store');
      this.#records = Object.assign(Object.create(null), data.secrets);
      for (const [name, value] of Object.entries(this.#records)) if (!validName(name) || typeof value !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw new Error('Invalid ciphertext');
      chmodSync(filePath, 0o600);
      this.#checkMode(filePath);
    } catch (error) { if (error.code !== 'ENOENT') throw error; this.#records = Object.create(null); }
  }
  #checkMode(path) {
    if (process.platform !== 'win32' && (lstatSync(path).mode & 0o777) !== 0o600) throw new Error('Secret store requires a filesystem supporting mode 0600');
  }
  #checkName(name) { if (!validName(name)) throw new TypeError('Invalid secret name'); }
  #available() {
    if (!this.#backend.isEncryptionAvailable() || this.#backend.getSelectedStorageBackend?.() === 'basic_text') throw new Error('Secure OS secret storage is unavailable');
  }
  #persist(records) {
    const temporary = `${this.#file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify({ version: 1, secrets: records }), { mode: 0o600, flag: 'wx', flush: true });
      this.#checkMode(temporary);
      renameSync(temporary, this.#file);
      this.#records = records;
      this.#revision++;
    } finally { try { unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
  }
  has(name) { this.#checkName(name); return Object.hasOwn(this.#records, name); }
  set(name, plaintext) {
    this.#checkName(name); this.#available();
    if (typeof plaintext !== 'string' || !plaintext || plaintext.length > 16384) throw new TypeError('Invalid secret value');
    const encrypted = this.#backend.encryptString(plaintext);
    if (!Buffer.isBuffer(encrypted) || !encrypted.length) throw new Error('Encryption failed');
    this.#persist(Object.assign(Object.create(null), this.#records, { [name]: encrypted.toString('base64') }));
    return { stored: true };
  }
  // Main-process-only API. Never exposed in the preload bridge or an IPC channel.
  get(name) { this.#checkName(name); if (!this.has(name)) return null; this.#available(); return this.#backend.decryptString(Buffer.from(this.#records[name], 'base64')); }
  delete(name) {
    this.#checkName(name);
    const existed = this.has(name); const next = Object.assign(Object.create(null), this.#records); delete next[name];
    this.#persist(next); return { deleted: existed };
  }
}
