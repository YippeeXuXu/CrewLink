import { execFileSync } from 'node:child_process';
import { mkdirSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOCAL_MODEL, missingModelFiles } from '../packages/memory/embedding-local.js';

const revision = '2c4055b12046f11709e9df2c122e59ffbdc2f900';
const cache = fileURLToPath(new URL('../.cache/bundled-embedding/', import.meta.url));
const dir = join(cache, LOCAL_MODEL);
for (const file of missingModelFiles(cache)) {
  const dest = join(dir, file);
  mkdirSync(dirname(dest), { recursive: true });
  console.log('Downloading', file);
  const url = `https://huggingface.co/${LOCAL_MODEL}/resolve/${revision}/${file}`;
  execFileSync('curl', ['--proto', '=https', '-fsSL', '--retry', '3', '-C', '-', '-o', dest + '.part', url], { stdio: 'inherit' });
  renameSync(dest + '.part', dest);
}
const missing = missingModelFiles(cache);
if (missing.length) throw new Error('离线向量模型文件缺失或为空：' + missing.join(', '));
console.log('Ready', dir);
