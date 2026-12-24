// Run only in the target Electron. The source travels over stdin, never via a staged file.
const fs = require('node:fs');
const vm = require('node:vm');
const v8 = require('node:v8');
const [version, platform, arch] = process.argv.slice(2);
if (process.versions.electron !== version || process.platform !== platform || process.arch !== arch) {
  throw Error('Wrong Electron target');
}
v8.setFlagsFromString('--no-lazy --no-flush-bytecode');
const source = fs.readFileSync(0, 'utf8');
const script = new vm.Script(source, { produceCachedData:true });
if (!script.cachedDataProduced) throw Error('Missing V8 code cache');
// Electron 45 binds the cache to a 32-byte source digest. Bind it to the
// same-length placeholder before sealing. Never override version, flags or snapshot.
const placeholder = ' '.repeat(source.length);
const header = new vm.Script(placeholder,{filename:'placeholder'}).createCachedData();
header.copy(script.cachedData, 8, 8, 40);
const check = new vm.Script(placeholder, {cachedData:script.cachedData});
if (check.cachedDataRejected || typeof check.runInThisContext() !== 'function') throw Error('Unsupported V8 cache layout');
fs.writeFileSync(1, script.cachedData);
