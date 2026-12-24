import { basename, extname, join } from 'node:path';
import { open, constants, mkdtemp, unlink } from 'node:fs/promises';
import { createWriteStream, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { pipeline } from 'node:stream/promises';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { CrewLinkError } from './shared.mjs';

const fail = code => { throw new CrewLinkError('business/' + code); };
export const MAX_BUSINESS_BYTES = 200 * 1024 * 1024;

export async function readBusinessTable(path, worker) {
  const extension = extname(path).toLowerCase();
  if (!['.csv', '.xlsx'].includes(extension)) fail('file-type');
  const directory = await mkdtemp(join(tmpdir(), 'crewlink-table-'));
  const close = () => rmSync(directory, { recursive:true, force:true });
  const filename = join(directory, 'input' + extension);
  const hash = createHash('sha256');
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await file.stat();
      if (!before.isFile() || before.size > MAX_BUSINESS_BYTES) fail('too-large');
      if (!before.size) fail('invalid-table');
      const stream = file.createReadStream({autoClose:false, end:before.size-1});
      stream.on('data', chunk => hash.update(chunk));
      await pipeline(stream, createWriteStream(filename,{flags:'wx', mode:0o600}));
      const after = await file.stat();
      if (before.mtimeMs !== after.mtimeMs || before.size !== after.size || stream.bytesRead !== before.size) fail('invalid-table');
    } finally { await file.close(); }
    const sheets = await worker.parse({kind:'business-table', filename, data:Buffer.alloc(0)});
    await unlink(filename);
    return {file:basename(path), hash:hash.digest('hex'), sheets, close, database:join(directory,'rows.sqlite')};
  } catch (error) {
    close();
    if (error.code === 'doc/table-limit') fail('too-large');
    if (['doc/invalid-table','doc/invalid-document'].includes(error.code)) fail('invalid-table');
    throw error;
  }
}

// Stream just the mapped columns into the caller's all-or-nothing transaction.
export function* mappedRows(table, { sheet, mapping }, fields, fraction = false) {
  const selected = table.sheets[sheet], keys = Object.keys(mapping);
  if (!selected || !keys.length || fields.some(f => f.required && !keys.includes(f.key))
    || keys.some(key => !fields.some(f => f.key === key) || !selected.headers[mapping[key]])
    || new Set(Object.values(mapping)).size !== keys.length) fail('mapping');
  const columns = Object.fromEntries(keys.map(key => [key, selected.headers[mapping[key]]]));
  const db = new DatabaseSync(table.database, {readOnly:true});
  try {
    const rows = db.prepare('SELECT line,cells,percentages FROM rows WHERE sheet=? ORDER BY line');
    for (const row of rows.iterate(selected.index)) {
      const cells = JSON.parse(row.cells), values = {};
      for (const key of keys) {
        const value = cells[mapping[key]];
        if (value === null) fail('formula');
        values[key] = value ?? '';
      }
      if (!Object.values(values).some(Boolean)) continue;
      yield { values, source: { file:table.file, hash:table.hash, sheet:selected.name, line:row.line, columns,
        ...(fraction || JSON.parse(row.percentages).includes(mapping.progress) ? {progressUnit:'fraction'} : {}),
        original:keys.map(key=>({column:mapping[key]+1,label:columns[key],value:values[key]})) } };
    }
  } finally { db.close(); }
}
