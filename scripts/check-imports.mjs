import { readdir, readFile, stat } from 'node:fs/promises';
import { dirname, extname, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const failures = [];
const dynamicImports = [];
const extensions = new Set(['.mjs', '.cjs', '.js', '.jsx', '.ts', '.tsx']);
async function walk(directory) {
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const files = [];
  for (const entry of entries) {
    if (['node_modules', 'dist', '.git'].includes(entry.name)) continue;
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) files.push(...await walk(path));
    else if (entry.isFile() && extensions.has(extname(path))) files.push(path);
  }
  return files;
}
// Small lexical scanner: quoted strings and comments cannot impersonate import syntax.
// Nonliteral dynamic imports are reported separately; they are not static relative paths.
function tokens(source) {
  const result = [];
  for (let i = 0; i < source.length;) {
    const c = source[i];
    if (/\s/.test(c)) { i++; continue; }
    if (source.startsWith('//', i)) { const end = source.indexOf('\n', i); i = end < 0 ? source.length : end + 1; continue; }
    if (source.startsWith('/*', i)) { const end = source.indexOf('*/', i + 2); i = end < 0 ? source.length : end + 2; continue; }
    if (c === '"' || c === "'" || c === '`') {
      const quote = c; let value = ''; i++;
      while (i < source.length && source[i] !== quote) {
        if (source[i] === '\\') { value += source[i++]; if (i < source.length) value += source[i++]; }
        else value += source[i++];
      }
      i++; result.push({ type: quote === '`' ? 'template' : 'string', value }); continue;
    }
    if (/[a-zA-Z_$]/.test(c)) {
      const start = i++;
      while (i < source.length && /[\w$]/.test(source[i])) i++;
      result.push({ type: 'word', value: source.slice(start, i) }); continue;
    }
    result.push({ type: 'punctuation', value: c }); i++;
  }
  return result;
}
function imports(source, file) {
  const all = tokens(source), found = [];
  for (let i = 0; i < all.length; i++) {
    if (all[i].type !== 'word' || !['import', 'export', 'require'].includes(all[i].value) || ['.', '#'].includes(all[i - 1]?.value)) continue;
    const kind = all[i].value, next = all[i + 1];
    if (kind === 'import' && next?.value === '.') continue;
    if (next?.value === '(' && kind !== 'export') {
      if (all[i + 2]?.type === 'string') found.push(all[i + 2].value);
      else if (all[i + 2]?.type === 'template' && !all[i + 2].value.includes('${')) found.push(all[i + 2].value);
      else dynamicImports.push(`${file}: nonliteral ${kind} requires runtime resolution`);
    } else if (kind === 'import' && next?.type === 'string') found.push(next.value);
    else if (kind !== 'require') {
      for (let j = i + 1; j < all.length && all[j].value !== ';'; j++) {
        if (all[j].type === 'word' && all[j].value === 'from' && all[j + 1]?.type === 'string') { found.push(all[j + 1].value); break; }
        if (['function', 'class', 'const', 'let', 'default'].includes(all[j].value)) break;
      }
    }
  }
  return found;
}
let count = 0;
for (const directory of ['electron', 'packages', 'apps', 'tests']) {
  for (const path of await walk(resolve(root, directory))) {
    count++;
    const source = await readFile(path, 'utf8'), name = relative(root, path);
    if (/@deepseek-ai\/|\b(?:tasks|todos|runs|acceptances)\.js\b/.test(source)) failures.push(`${name}: forbidden legacy reference`);
    for (const specifier of imports(source, name)) {
      if (specifier.includes('\\')) { failures.push(`${name}: escaped import is not allowed: ${specifier}`); continue; }
      if (!specifier.startsWith('.')) continue;
      try {
        const resolved = resolve(dirname(path), specifier);
        if (!(await stat(resolved)).isFile()) throw new Error('Not a file');
      } catch { failures.push(`${name}: missing relative import ${specifier}`); }
    }
  }
}
if (failures.length) { console.error(failures.join('\n')); process.exitCode = 1; }
else console.log(`Import check passed: ${count} source files`);
if (dynamicImports.length) console.log(`Runtime-only imports (${dynamicImports.length}):\n${dynamicImports.join('\n')}`);
