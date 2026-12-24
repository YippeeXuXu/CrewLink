import { MAX_PPTX_ENTRIES } from '../packages/core/contracts/doc-parser.mjs';
import { decodeText } from '../packages/shared/text-decoding.js';
import { workerTextPage } from '../packages/shared/text-page.js';
import { zipInventory } from '../packages/office/zip.js';
import { MAX_ZIP_ENTRY_BYTES, MAX_ZIP_TOTAL_BYTES, MAX_PNG_DIMENSION, MAX_PNG_PIXELS, DOC_PROTOCOL_VERSION } from '../packages/core/contracts/doc-parser.mjs';
import { extname } from 'node:path';
import { Package } from '../packages/office/package.js';
import { documentTypes, parseKind, archiveExtension } from '../packages/shared/document-formats.js';
import { pptxEdit } from '../packages/office/pptx.js';
import { decodePng } from '../packages/office/png.js';
import { unpackOfficePayload } from '../packages/runtime/delivery-office.mjs';

const MAX_OUTPUT_CHARS = 500_000;
const AUTO_KINDS = new Map([
  ...Object.keys(documentTypes).map(ext => [ext, parseKind(ext)]),
  ['.png', 'validate-png'], ...['.md', '.markdown', '.txt', '.csv', '.tsv', '.json'].map(extension => [extension, 'parse-text']),
]);

// Bound the entire serialized result, including cell addresses and structural overhead.
// Truncation keeps a valid object/array prefix and never returns partial JSON text.
function boundedResult(result, requested = MAX_OUTPUT_CHARS) {
  if (!Number.isSafeInteger(requested) || requested < 32) throw new Error('doc/output-limit');
  let remaining = Math.min(requested, MAX_OUTPUT_CHARS) - 18;
  let truncated = Boolean(result.truncated);
  const omitted = Symbol('omitted');
  const copy = value => {
    if (typeof value === 'string') {
      if (remaining < 2) return omitted;
      let output = value;
      if (output.length + 2 > remaining || JSON.stringify(output).length > remaining) {
        let low = 0, high = Math.min(value.length, remaining - 2);
        while (low < high) {
          const middle = Math.ceil((low + high) / 2);
          if (JSON.stringify(value.slice(0, middle)).length <= remaining) low = middle;
          else high = middle - 1;
        }
        output = value.slice(0, low);
        if (/[\uD800-\uDBFF]$/.test(output)) output = output.slice(0, -1);
        truncated = true;
      }
      remaining -= JSON.stringify(output).length;
      return output;
    }
    if (value === null || typeof value !== 'object') {
      const encoded = JSON.stringify(value);
      if (encoded === undefined || encoded.length > remaining) return omitted;
      remaining -= encoded.length;
      return value;
    }
    if (remaining < 2) return omitted;
    remaining -= 2;
    const array = Array.isArray(value), output = array ? [] : {};
    let count = 0;
    for (const [key, child] of Object.entries(value)) {
      if (child === undefined) continue;
      const overhead = (count ? 1 : 0) + (array ? 0 : JSON.stringify(key).length + 1);
      const before = remaining;
      remaining -= overhead;
      const next = remaining >= 0 ? copy(child) : omitted;
      if (next === omitted) { remaining = before; truncated = true; break; }
      if (array) output.push(next);
      else Object.defineProperty(output, key, { value: next, enumerable: true });
      count++;
    }
    return output;
  };
  const { truncated: ignored, ...content } = result;
  const output = copy(content);
  if (output === omitted) throw new Error('doc/output-limit');
  return { ...output, truncated };
}

// A small sharedStrings.xml can expand into gigabytes of repeated cell values.
// Count the complete JSON stream but only retain the requested window and one lookahead.
function workbookPage(workbook, { offset = 0, limit = MAX_OUTPUT_CHARS }) {
  const end = offset + Math.min(limit,MAX_OUTPUT_CHARS) + 1;
  let text = '', totalChars = 0;
  const append = piece => {
    const start = totalChars;
    totalChars += piece.length;
    if (start < end && totalChars > offset) text += piece.slice(Math.max(0,offset - start),end - start);
  };
  const lengths = new Map();
  function visit(value) {
    if (!value || typeof value !== 'object') {
      if (typeof value === 'string' && value.length > 512) {
        const length = lengths.get(value);
        if (length && (totalChars >= end || totalChars + length <= offset)) { totalChars += length; return; }
        const json = JSON.stringify(value);
        lengths.set(value,json.length);
        append(json);
      } else append(JSON.stringify(value));
      return;
    }
    const array = Array.isArray(value);
    append(array ? '[' : '{');
    let first = true;
    for (const key of Object.keys(value)) {
      const child = value[key];
      if (child === undefined) continue;
      if (!first) append(',');
      if (!array) append(JSON.stringify(key) + ':');
      visit(child);
      first = false;
    }
    append(array ? ']' : '}');
  }
  visit(workbook);
  const page = workerTextPage(text,{limit});
  const next = offset + page.text.length;
  return { ...page, totalChars, offset, truncated:next < totalChars, nextOffset:next < totalChars ? next : null };
}

// The desktop editor supplies plain paragraphs or tab-separated cells, never formulas.
function officeFromText(extension, data) {
  if (!['.docx', '.xlsx'].includes(extension) || data.length > 1_500_000) throw new Error('doc/invalid-request');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(data);
  if (text.length > 500_000) throw new Error('doc/input-limit');
  const lines = text.split('\n');
  const request = extension === '.docx' ? { format: 'docx', paragraphs: lines }
    : { format: 'xlsx', sheets: [{ name: '工作表', rows: lines.map(line => line.split('\t')) }] };
  return { request, source: Buffer.alloc(0) };
}

async function parse(request) {
  if (request.version !== DOC_PROTOCOL_VERSION || typeof request.id !== 'string') throw new Error('doc/invalid-request');
  const data = Buffer.from(request.data.buffer, request.data.byteOffset, request.data.byteLength);
  if (data.length > MAX_ZIP_TOTAL_BYTES) throw new Error('doc/input-limit');
  if (request.kind === 'business-table') {
    const { stageBusinessTable } = await import('../packages/runtime/business-table-worker.mjs');
    return stageBusinessTable(request.filename);
  }
  if (request.kind === 'text') {
    if (data.length > MAX_ZIP_ENTRY_BYTES) throw new Error('doc/input-limit');
    return { text: decodeText(data) };
  }
  if (request.kind === 'png') {
    if (data.length < 33 || !data.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) || data.toString('ascii', 12, 16) !== 'IHDR' || data.readUInt32BE(8) !== 13) throw new Error('doc/invalid-png');
    const width = data.readUInt32BE(16), height = data.readUInt32BE(20);
    if (!width || !height || width > MAX_PNG_DIMENSION || height > MAX_PNG_DIMENSION || width * height > MAX_PNG_PIXELS) throw new Error('doc/png-limit');
    return { width, height }; // Metadata only; not a full PNG integrity/decode claim.
  }
  if (request.kind === 'zip-inventory') return zipInventory(data);
  if (request.kind === 'write-message-docx') {
    if (data.length > 1024 * 1024) throw new Error('doc/input-limit');
    const { messageDocx } = await import('../packages/runtime/delivery-word.mjs');
    return { data: messageDocx(JSON.parse(data.toString('utf8'))) };
  }
  if (request.kind === 'write-office' || request.kind === 'write-office-text') {
    const fromText = request.kind === 'write-office-text';
    const { request: office, source } = fromText ? officeFromText(request.extension, data) : unpackOfficePayload(data);
    let bytes;
    if (office.format === 'docx') {
      if (source.length) {
        const { reviseWord } = await import('../packages/office/docx.js');
        bytes = reviseWord(Package.open(source), office);
      } else {
        const { docxCreate } = await import('../packages/office/docx-create.js');
        bytes = docxCreate(office);
      }
    } else if (office.format === 'xlsx') {
      const { xlsxCreate, xlsxUpdate } = await import('../packages/office/xlsx-write.js');
      if (source.length) {
        const { MAX_XLSX_UPDATES } = await import('../packages/office/xlsx-policy.js');
        bytes = source;
        for (let i = 0; i < office.cells.length; i += MAX_XLSX_UPDATES) {
          const operations = office.cells.slice(i, i + MAX_XLSX_UPDATES);
          bytes = (await xlsxUpdate({ buffer:bytes, operations })).buffer;
          if (bytes.length > MAX_ZIP_ENTRY_BYTES) throw new Error('doc/output-limit');
        }
      } else bytes = (await xlsxCreate({ ...office, recalculate: !fromText })).buffer;
      if (!source.length) {
        // New workbook timestamps otherwise change the hash on an identical upload retry.
        const pkg = Package.open(bytes);
        pkg.put('docProps/core.xml', pkg.get('docProps/core.xml').toString().replace(/<dcterms:(created|modified)\b[^>]*>[^<]*<\/dcterms:\1>/g, ''));
        bytes = pkg.save();
      }
    } else if (office.format === 'pptx') {
      const { createDeliverySlides } = await import('../packages/runtime/delivery-slides.mjs');
      bytes = source.length ? pptxEdit(Package.open(source, { maxEntries:MAX_PPTX_ENTRIES }), office) : createDeliverySlides(office.slides);
    } else throw new Error('doc/unsupported-kind');
    if (bytes.length > MAX_ZIP_ENTRY_BYTES) throw new Error('doc/output-limit');
    return { data: bytes };
  }
  let kind = request.kind;
  const member = kind === 'read-archive-entry';
  if (member) {
    if (!archiveExtension.test(request.extension) || !request.filename) throw new Error('doc/invalid-request');
    kind = parseKind(request.extension.toLowerCase());
  }
  const compact = kind === 'parse-office-text';
  if (compact || kind === 'parse-office-auto') {
    const extension = request.extension ?? (typeof request.filename === 'string' ? extname(request.filename) : '');
    kind = typeof extension === 'string' ? AUTO_KINDS.get(extension.toLowerCase()) : undefined;
  }
  const options = request.options ?? {};
  if (kind === 'delivery-table' || kind === 'compare-tables') {
    const { tablePage, compareTables } = await import('../packages/office/table-review.js');
    return (kind === 'delivery-table' ? tablePage : compareTables)(data, request.extension, options);
  }
  if (kind === 'sleep') {
    const ms = options.ms ?? 0;
    if (!Number.isSafeInteger(ms) || ms < 0 || ms > 15_000) throw new Error('doc/invalid-request');
    await new Promise(resolve => setTimeout(resolve, ms));
    return { sleptMs: ms };
  }
  const paged = options.offset !== undefined || options.limit !== undefined;
  if (kind === 'read-chat-markdown') return workerTextPage(data.toString('utf8'), options);
  if (kind === 'parse-text') {
    if (paged) return workerTextPage(decodeText(data), options);
    if (data.length > MAX_ZIP_ENTRY_BYTES) throw new Error('doc/input-limit');
    return boundedResult({ text: decodeText(data) }, options.maxOutputChars);
  }
  if (kind === 'validate-png') {
    const { width, height } = decodePng(data);
    return { width, height };
  }
  if (kind === 'parse-pdf' || kind === 'parse-pdf-pages') {
    const { pdfExtractText } = await import('../packages/office/pdf-read.js');
    const includePages = kind === 'parse-pdf-pages';
    if (paged && !includePages) return pdfExtractText(data, { offset: 0, ...options });
    const { text, pages, ...metadata } = await pdfExtractText(data, { ...options, includePages });
    if (options.maxOutputChars !== undefined && options.maxOutputChars < JSON.stringify(metadata).length + 32) {
      throw new Error('doc/output-limit');
    }
    return boundedResult({ ...metadata, ...(includePages ? { pages } : { text }) }, options.maxOutputChars);
  }
  if (kind && parseKind('.' + kind.slice(6)) === kind) {
    const { readDocument } = await import('../packages/office/document-reader.js');
    const result = await readDocument(kind, data, {
      ...(member && {archiveEntry:request.filename,page:{offset:0,...options}}),
      compactLimit: compact ? Math.min(options.maxOutputChars ?? MAX_OUTPUT_CHARS, MAX_OUTPUT_CHARS) : undefined,
    });
    // Structured callers can reassemble later sheets/slides. Plain-text adapters page the text itself.
    if (member && result.nextOffset !== undefined) return result;
    if (paged && result.sheets) return workbookPage(result, options);
    if (paged) return workerTextPage(result.text ?? JSON.stringify(result), options);
    return boundedResult(result, options.maxOutputChars);
  }
  throw new Error('doc/unsupported-kind');
}
const port = process.parentPort;
const send = value => port ? port.postMessage(value) : process.send?.(value);
const receive = async request => {
  try { send({ version: DOC_PROTOCOL_VERSION, id: request.id, ok: true, result: await parse(request) }); }
  catch (error) {
    const code = /^doc\/[a-z-]+$/.test(error.code) ? error.code
      : /^office\/[a-z-]+$/.test(error.code) ? error.code.replace(/^office\//, 'doc/')
      : /^doc\/[a-z-]+$/.test(error.message) ? error.message : 'doc/invalid-document';
    send({ version: DOC_PROTOCOL_VERSION, id: request?.id, ok: false, error: { code, ...(code === 'doc/ambiguous-edit' && { candidates: error.candidates, total: error.total }) } });
  }
};
if (port) port.on('message', event => receive(event.data));
else process.on('message', receive);
