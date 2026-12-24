// This file is minified with per-build constants. No source fallback on authentication/cache failure.
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { createDecipheriv } = require('node:crypto');
const { Script } = require('node:vm');
const { setFlagsFromString } = require('node:v8');
const { createRequire } = require('node:module');
const root = MAIN ? join(__dirname, '..', 'app.asar.unpacked') : __dirname;
const external = createRequire(join(root, 'entry.cjs'));
function open(name, bytes = readFileSync(join(__dirname, name)), key = KEY) {
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(key, 'base64'), bytes.subarray(0,12));
  decipher.setAAD(Buffer.from(name));
  decipher.setAuthTag(bytes.subarray(12,28));
  const plain = decipher.update(bytes.subarray(28));
  decipher.final();
  return plain;
}
function cache(cachedData, length) {
  setFlagsFromString('--no-lazy --no-flush-bytecode');
  try {
    const script = new Script(' '.repeat(length), { cachedData });
    if (script.cachedDataRejected) throw Error('Incompatible Electron code cache');
    return script.runInThisContext();
  } finally {
    setFlagsFromString('--lazy');
  }
}
cache(open(PAYLOAD), LENGTH)(external, root, __dirname, open, name => import(name), cache);
