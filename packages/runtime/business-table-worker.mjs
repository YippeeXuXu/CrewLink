// Only the isolated document worker opens these private snapshots. The host gets
// sheet metadata and a short preview, never a million-row structured clone.
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join, basename } from 'node:path';
import ExcelJS from 'exceljs';
import unzipper from 'unzipper';
import { Transform } from 'node:stream';
import { crc32 } from 'node:zlib';
import { validateRelativeDeliverablePath } from '../core/contracts/file-gateway.mjs';
import { ZIP_LIMITS } from '../office/zip.js';

const invalid = () => { throw new Error('doc/invalid-table'); };
const large = () => { throw new Error('doc/table-limit'); };
async function csv(path, emit) {
  const input = createReadStream(path, { encoding:'utf8' });
  const lines = createInterface({input, crlfDelay:Infinity});
  let line = 0, start = 1, cells = [], value = '', quoted = false, closed = false;
  try {
    for await (let text of lines) {
      if (++line === 1) text = text.replace(/^\uFEFF/, '');
      for (let i = 0; i <= text.length; i++) {
        const ch = text[i] ?? '\n';
        if (quoted) {
          if (ch === '"' && text[i + 1] === '"') { value += ch; i++; }
          else if (ch === '"') { quoted = false; closed = true; }
          else value += ch;
        } else if (ch === ',' || ch === '\n') {
          cells.push(value.trim());
          if (cells.length > 1024) large();
          value = ''; closed = false;
          if (ch === '\n') { emit(start, cells, []); cells = []; start = line + 1; }
        } else if (ch === '"' && !value && !closed) quoted = true;
        else if (closed || ch === '"') invalid();
        else value += ch;
      }
    }
    if (quoted) invalid();
  } finally { lines.close(); input.destroy(); }
}

// ExcelJS 4.4's forward-only reader can miss the last workbook.xml entry or
// spool worksheets before their styles exist. Open parts in relationship order.
async function* worksheets(path) {
  const zip = await unzipper.Open.file(path);
  if (zip.files.length > ZIP_LIMITS.maxEntries) large();
  const parts = new Map();
  for (const file of zip.files) {
    validateRelativeDeliverablePath(file.path.replace(/\/$/, ''));
    if (parts.has(file.path) || file.flags & 1 || ![0,8].includes(file.compressionMethod)) invalid();
    parts.set(file.path,file);
  }
  const reader = new ExcelJS.stream.xlsx.WorkbookReader(path, { styles:'cache', hyperlinks:'ignore' });
  let expanded = 0;
  function part(name) {
    const file = parts.get(name);
    if (!file || file.type !== 'File') invalid();
    const input = file.stream();
    let bytes = 0, checksum = 0;
    const out = new Transform({
      transform(chunk, _encoding, done) {
        bytes += chunk.length;
        expanded += chunk.length;
        if (expanded > 1024 ** 3 || (bytes >= ZIP_LIMITS.ratioCheckMinBytes &&
            bytes > ZIP_LIMITS.maxCompressionRatio * file.compressedSize)) return done(new Error('doc/table-limit'));
        checksum = crc32(chunk, checksum);
        done(null,chunk);
      },
      flush(done) {
        done(bytes === file.uncompressedSize && checksum === file.crc32 ? null : new Error('doc/invalid-table'));
      },
    });
    input.on('error', error => out.destroy(error));
    out.on('close', () => input.destroy());
    return input.pipe(out);
  }
  await reader._parseRels(part('xl/_rels/workbook.xml.rels'));
  await reader._parseWorkbook(part('xl/workbook.xml'));
  if (parts.has('xl/styles.xml')) await reader._parseStyles(part('xl/styles.xml'));
  if (parts.has('xl/sharedStrings.xml')) {
    for await (const _ of reader._parseSharedStrings(part('xl/sharedStrings.xml'))) { /* cached by reader */ }
  }
  for (const sheet of reader.model.sheets) {
    const rel = reader.workbookRels.find(item => item.Id === sheet.rId);
    if (!rel?.Type?.endsWith('/worksheet')) continue;
    const match = /^(?:\/?xl\/)?worksheets\/sheet(\d+)\.xml$/.exec(rel.Target);
    if (!match || rel.TargetMode === 'External') invalid();
    const [{ value }] = reader._parseWorksheet(part('xl/worksheets/sheet' + match[1] + '.xml'), match[1]);
    value.name = sheet.name;
    yield value;
  }
}

export async function stageBusinessTable(path) {
  if (!/^input\.(csv|xlsx)$/.test(basename(path)) || !/^crewlink-table-[\w-]+$/.test(basename(dirname(path)))) invalid();
  const db = new DatabaseSync(join(dirname(path), 'rows.sqlite'));
  const sheets = [];
  let count = 0;
  try {
    db.exec('PRAGMA journal_mode=OFF; CREATE TABLE rows(sheet INTEGER, line INTEGER, cells TEXT, percentages TEXT, PRIMARY KEY(sheet,line)) WITHOUT ROWID; BEGIN');
    const insert = db.prepare('INSERT INTO rows VALUES(?,?,?,?)');
    function sheet(name) {
      const index = sheets.length;
      const meta = { name, headers:null, count:0, preview:[], previewPercentColumns:[], progressUnits:[], index };
      sheets.push(meta);
      return (line, cells, percentages) => {
        if (!cells.some(v => v === null || v)) return;
        if (!meta.headers) {
          meta.headers = Array.from(cells, v => v ?? '');
          if (!meta.headers.some(Boolean)) invalid();
          meta.progressUnits = meta.headers.map(() => 'formatted');
          return;
        }
        if (++count > 1_000_000) large();
        meta.count++;
        if (meta.count <= 3) { meta.preview.push(cells); meta.previewPercentColumns.push(percentages); }
        for (let i = 0; i < Math.min(cells.length, meta.headers.length); i++) {
          const raw = cells[i], previous = meta.progressUnits[i];
          if (!raw || previous === 'integer' || percentages.includes(i) || /[%％]$/.test(raw)) continue;
          const n = Number(raw);
          if (n > 1) meta.progressUnits[i] = 'integer';
          else if (n > 0 && n < 1) meta.progressUnits[i] = 'fraction';
          else if (previous === 'formatted') meta.progressUnits[i] = '';
        }
        insert.run(index, line, JSON.stringify(cells), JSON.stringify(percentages));
      };
    }
    if (path.endsWith('.csv')) await csv(path, sheet('CSV'));
    else {
      for await (const worksheet of worksheets(path)) {
        const emit = sheet(worksheet.name);
        for await (const row of worksheet) {
          const cells = [], percentages = [];
          row.eachCell((cell, column) => {
            if (column > 1024) large();
            const value = cell.value;
            if (value?.formula !== undefined || value?.sharedFormula !== undefined) cells[column-1] = null;
            else if (value instanceof Date) cells[column-1] = value.toISOString().slice(0,10);
            else cells[column-1] = cell.text.trim();
            if (typeof value === 'number' && /%/.test((cell.numFmt ?? '').replace(/"[^"]*"|[\\_*].|\[[^\]]*\]/g,'').split(';')[0]))
              percentages.push(column-1);
          });
          // Sparse cells are blank. Only actual formulas use the null sentinel.
          emit(row.number, Array.from(cells, value => value === undefined ? '' : value), percentages);
        }
      }
    }
    db.exec('COMMIT');
    if (!count) invalid();
    return sheets.filter(s => s.count);
  } finally { db.close(); }
}
