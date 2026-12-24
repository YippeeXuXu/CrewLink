import { execFileSync } from 'node:child_process';
import { mkdir, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { speechModels, verified } from '../packages/runtime/meeting-asr.mjs';

const dir = fileURLToPath(new URL('../.cache/bundled-asr/', import.meta.url));
await mkdir(dir, { recursive: true });
for (const model of speechModels) {
  const dest = join(dir, model.file);
  if (await verified(dest, model)) continue;
  console.log('Downloading', model.file);
  // curl honors HTTPS_PROXY / ALL_PROXY and resumes interrupted transfers.
  const part = dest + '.part';
  execFileSync('curl', ['--proto', '=https', '-fsSL', '--retry', '3', '-C', '-', '-o', part, model.url], { stdio:'inherit' });
  if (!await verified(part, model)) {
    await unlink(part);
    throw Error('Checksum mismatch: ' + model.file);
  }
  await rename(part, dest);
}
console.log('Verified', dir);
