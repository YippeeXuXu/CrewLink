import { MAX_XLSX_ROWS, MAX_XLSX_COLUMNS, MAX_FORMULA_CHARS, validAddress, safeFormula } from '../office/xlsx-policy.js';
import { extname } from 'node:path';
import { validateRelativeDeliverablePath, validateRelativeReadPath } from '../core/contracts/file-gateway.mjs';
import { CrewLinkError } from './shared.mjs';
import { deliveryPrintHTML, escapeMarkup } from './delivery-markup.mjs';

const text = (maxLength = 12000, minLength = 1) => ({ type: 'string', minLength, maxLength });
const array = (items, maxItems, minItems = 1) => ({ type: 'array', items, minItems, ...(maxItems !== undefined && { maxItems }) });
const object = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });
const scalar = { anyOf: [text(32000, 0), { type: 'number' }, { type: 'boolean' }, { type: 'null' }] };
const cellValue = { anyOf: [...scalar.anyOf, object({ formula: text(MAX_FORMULA_CHARS), result: scalar }, ['formula'])] };
const cell = { ...text(10), pattern: '^[A-Z]{1,3}[1-9][0-9]{0,6}$' };
const index = { type: 'integer', minimum: 1, maximum: 1_048_576 };
const flag = { type: 'boolean' };
const paragraph = { paragraphIndex: index, paragraphId: text(64) };
const table = { tableIndex: index, row: index, column: index };
const shape = { shapeIndex: index, shapeId: { anyOf: [text(64), index] } };
const replacements = { ...array(object({ find: text(4000), text: text(12000, 0), ...paragraph, ...table, ...shape,
  slideNumber: index, occurrence: index, replaceAll: flag }, ['find', 'text']), 500),
  description: '序号从 1 开始。多处命中请按候选位置或 occurrence 指定一处。仅明确要求批量修改时使用 replaceAll。Word 可指定段落编号、ID 或表格编号及行列。PPT 可指定页码和形状。' };
const action = { type: 'string', enum: ['insert', 'delete'] };
const side = { type: 'string', enum: ['before', 'after'], description: '默认插在目标之前。' };
const slideEdit = object({ slide: index, slideNumber: index, ...shape, replacements, note: text(32000, 0),
  action, side, title: text(160), bullets: array(text(32000), undefined, 0) }, []);
export const OFFICE_REQUEST_SCHEMA = object({
  format: { type: 'string', enum: ['docx', 'xlsx', 'pptx', 'pdf'], description: '目标文件格式。PDF 支持新建。' },
  title: { ...text(240), description: '新建 Word 或 PDF 时的标题。修订时忽略此字段，改标题请使用 replacements。' },
  paragraphs: array({ type:'string' }),
  sheets: array(object({ name: text(31), rows: array(array(cellValue, MAX_XLSX_COLUMNS, 0), MAX_XLSX_ROWS, 0) })),
  slides: array(object({ title: text(160), bullets: array(text(32000), undefined, 0), note: text(32000, 0) }, ['title','bullets'])),
  sourcePath: { ...text(4096), description: '可选的项目内源文件相对路径。编辑生成新副本，目标必须是不同路径。' },
  replacements, replaceAll: flag,
  paragraphEdits: { ...array(object({ action, ...paragraph, side, text: text(12000, 0) }, ['action']), 100),
    description: '对当前段落按顺序插入或删除，paragraphIndex 从 1 开始，也可用 paragraphId。' },
  slideEdits: { ...array(slideEdit, 500), description: '修订 PPTX。按当前放映顺序指定 slideNumber（从 1 开始），可替换文字、设置 note 或用 action 插页（title、bullets）和删页。' },
  cells: array({ anyOf: [object({ sheet: text(31), cell, value: cellValue }), object({ sheet: text(31), cell, formula: text(MAX_FORMULA_CHARS) })] }),
}, ['format']);

function match(value, rule) {
  if (rule.anyOf) return rule.anyOf.some(candidate => match(value, candidate));
  if (rule.type === 'null') return value === null;
  if (rule.type === 'string') return typeof value === 'string' && value.length >= (rule.minLength ?? 0) && value.length <= (rule.maxLength ?? Infinity)
    && (!rule.pattern || new RegExp(rule.pattern).test(value)) && (!rule.enum || rule.enum.includes(value));
  if (rule.type === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (rule.type === 'integer') return Number.isSafeInteger(value) && value >= rule.minimum && value <= rule.maximum;
  if (rule.type === 'boolean') return typeof value === 'boolean';
  if (rule.type === 'array') return Array.isArray(value) && value.length >= rule.minItems && value.length <= (rule.maxItems ?? Infinity) && value.every(item => match(item, rule.items));
  return value && typeof value === 'object' && [null, Object.prototype].includes(Object.getPrototypeOf(value))
    && rule.required.every(key => Object.hasOwn(value, key))
    && Object.entries(value).every(([key, item]) => Object.hasOwn(rule.properties, key) && match(item, rule.properties[key]));
}

export function validateOfficeRequest(input) {
  const fail = () => { throw new CrewLinkError('doc/invalid-request'); };
  if (!match(input, OFFICE_REQUEST_SCHEMA)) fail();
  const { sourcePath, format, paragraphs, title, replacements, cells, sheets, slides, slideEdits } = input;
  const { paragraphEdits, replaceAll } = input;
  const present = (item, fields) => Object.keys(fields).some(key => Object.hasOwn(item, key));
  function checkReplacement(item, parent = {}) {
    if (item.occurrence && (item.replaceAll ?? replaceAll)) fail();
    if (format === 'docx') {
      if (present(item, shape) || item.slideNumber) fail();
      if (present(item, table) && (!item.tableIndex || !item.row || !item.column || present(item, paragraph))) fail();
    } else if (present(item, paragraph) || present(item, table) || (parent.slideNumber || parent.slide) && item.slideNumber) fail();
    if (present(parent, shape) && present(item, shape)) fail();
  }
  for (const item of replacements ?? []) checkReplacement(item);
  if (replaceAll !== undefined && (!sourcePath || !['docx','pptx'].includes(format))) fail();
  if (paragraphEdits) {
    if (format !== 'docx' || !sourcePath) fail();
    for (const edit of paragraphEdits) {
      if (!present(edit, paragraph) || (edit.action === 'insert' ? edit.text === undefined : edit.text !== undefined || edit.side)) fail();
    }
  }
  if (slideEdits) {
    if (format !== 'pptx' || !sourcePath || replacements || cells) fail();
    for (const edit of slideEdits) {
      if (Boolean(edit.slide) === Boolean(edit.slideNumber)) fail();
      if (edit.action) {
        if (edit.replacements || present(edit, shape) || (edit.action === 'insert' ? !edit.title : edit.title || edit.bullets || edit.side || edit.note !== undefined)) fail();
      } else if (edit.side || edit.title || edit.bullets || (!edit.replacements && (edit.note === undefined || present(edit, shape)))) fail();
      for (const item of edit.replacements ?? []) checkReplacement(item, edit);
    }
  }
  const edits = format === 'xlsx' ? Boolean(cells && !replacements)
    : ['docx', 'pptx'].includes(format) && Boolean((replacements || slideEdits || paragraphEdits) && !cells);
  const content = format === 'xlsx' ? Boolean(sheets && !title && !paragraphs && !slides)
    : format === 'pptx' ? Boolean(slides && !title && !paragraphs && !sheets)
      : Boolean((title || paragraphs) && !sheets && !slides);
  if (sourcePath ? (!edits || sheets || slides || paragraphs) : (!content || cells || replacements)) fail();
  const checkFormula = value => {
    if (typeof value?.formula === 'string' && !safeFormula(value.formula.replace(/^=/, ''))) fail();
  };
  for (const sheet of sheets ?? []) for (const row of sheet.rows) row.forEach(checkFormula);
  for (const item of cells ?? []) {
    const [, column, row] = /^([A-Z]+)(\d+)$/.exec(item.cell);
    if (!validAddress(column, row)) fail();
    checkFormula(item.formula ? item : item.value);
  }
  // A revision edits the original in place in memory. A supplied title is only a creation hint.
  if (sourcePath && title) {
    const { title: ignored, ...revision } = input;
    return revision;
  }
  return input;
}

function archivePayload(request, source) {
  const requestBytes = Buffer.from(JSON.stringify(request));
  if (requestBytes.length > 50 * 1024 * 1024) throw new CrewLinkError('doc/input-limit');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(requestBytes.length);
  return Buffer.concat([header, requestBytes, source ?? Buffer.alloc(0)]);
}

export function unpackOfficePayload(payload) {
  if (payload.length < 4) throw new CrewLinkError('doc/invalid-request');
  const requestSize = payload.readUInt32LE();
  if (requestSize > 50 * 1024 * 1024 || requestSize > payload.length - 4) throw new CrewLinkError('doc/input-limit');
  const request = validateOfficeRequest(JSON.parse(payload.toString('utf8', 4, 4 + requestSize)));
  const source = payload.subarray(4 + requestSize);
  if (Boolean(request.sourcePath) !== Boolean(source.length)) throw new CrewLinkError('doc/invalid-request');
  return { request, source };
}

export function sameDeliveryPath(a, b, platform = process.platform) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const canonical = value => {
    const path = value.replaceAll('\\', '/');
    return platform === 'darwin' || platform === 'win32' ? path.normalize('NFC').toLowerCase() : path;
  };
  return canonical(a) === canonical(b);
}

export async function prepareOfficeDeliverable({ fileGateway, docWorkerHost, printPdf, options, relPath, office }) {
  const request = validateOfficeRequest(office);
  const targetPath = validateRelativeDeliverablePath(relPath).replace(/^deliverables\//, '');
  const sourcePath = request.sourcePath ? validateRelativeReadPath(request.sourcePath) : null;
  if (extname(targetPath).toLowerCase() !== `.${request.format}`
    || (sourcePath && (sameDeliveryPath(sourcePath, `deliverables/${targetPath}`) || extname(sourcePath).toLowerCase() !== `.${request.format}`))) {
    throw new CrewLinkError('delivery/invalid-office-target');
  }
  options.signal?.throwIfAborted();
  let source, originPath = sourcePath;
  if (sourcePath) {
    // Read consent is independent from write consent; recording dispatch is reserved for the final write.
    const { onDispatched, ...readOptions } = options;
    source = await fileGateway.readProjectBytes({ ...readOptions, relPath: sourcePath });
    if (sameDeliveryPath(options.returnReference?.filePath, sourcePath)) {
      if (options.returnReference.sha256 !== source.sha256) throw new CrewLinkError('delivery/original-changed');
      // Retain the snapshot spelling for version-chain lookup, including on case-insensitive volumes.
      originPath = options.returnReference.filePath;
    }
  }
  options.authorize?.();
  let data;
  if (request.format === 'pdf') {
    if (!printPdf) throw new CrewLinkError('delivery/export-unavailable');
    const heading = request.title ? `<h1>${escapeMarkup(request.title)}</h1>` : '';
    const body = (request.paragraphs ?? []).map(line => `<p>${escapeMarkup(line)}</p>`).join('');
    data = await printPdf(deliveryPrintHTML(heading + body));
  } else {
    if (!docWorkerHost) throw new CrewLinkError('doc/worker-unavailable');
    const reply = await docWorkerHost.parse({ kind: 'write-office', data: archivePayload(request, source?.data) });
    data = reply.data;
  }
  options.signal?.throwIfAborted();
  options.authorize?.();
  return { data, relPath: targetPath, ...(source ? { source: { relPath: originPath, sha256: source.sha256 } } : {}) };
}
