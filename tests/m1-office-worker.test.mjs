import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import {
  Package, checkPackage, docxCreate, docxRead, xlsxCreate, xlsxUpdate, xlsxInventory, xlsxRead,
  pdfExtractText, PDF_LIMITS, PDF_SCANNED_NOTICE, XLSX_WRITE_LIMITS, FORMULA_RECALC_NOTE,
  writeZip, crc32, encodePng,
} from '../packages/office/index.js';
import { DocWorkerHost } from '../electron/doc-worker-host.mjs';

// Real PDF cross-reference offsets and stream lengths, no extraction mocks.
function pdfFixture(text = 'CrewLink office worker extracts real selectable PDF text.', pages = 1) {
  const stream = text ? `BT /F1 12 Tf 40 100 Td (${text.replace(/[\\()]/g, '\\$&')}) Tj ET` : '';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${pages} /Kids [${Array.from({ length: pages }, (_, i) => `${5 + i} 0 R`).join(' ')}] >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
    ...Array.from({ length: pages }, () => '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 200] /Resources << /Font << /F1 3 0 R >> >> /Contents 4 0 R >>'),
  ];
  let pdf = '%PDF-1.4\n', offsets = [0];
  objects.forEach((body, index) => { offsets.push(Buffer.byteLength(pdf)); pdf += `${index + 1} 0 obj\n${body}\nendobj\n`; });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.slice(1).map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf);
}

function pngBomb() {
  const chunk = (name, bytes) => {
    const type = Buffer.from(name), size = Buffer.alloc(4), crc = Buffer.alloc(4);
    size.writeUInt32BE(bytes.length); crc.writeUInt32BE(crc32(Buffer.concat([type, bytes])));
    return Buffer.concat([size, type, bytes, crc]);
  };
  const header = Buffer.alloc(13); header.writeUInt32BE(1, 0); header.writeUInt32BE(1, 4); header[8] = 8; header[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc(2 * 1024 * 1024))), chunk('IEND', Buffer.alloc(0))]);
}

function pptxFixture() {
  const p = 'http://schemas.openxmlformats.org/presentationml/2006/main';
  const a = 'http://schemas.openxmlformats.org/drawingml/2006/main';
  const r = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  return writeZip([
    { name: '[Content_Types].xml', data: '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/></Types>' },
    { name: '_rels/.rels', data: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${r}/officeDocument" Target="ppt/presentation.xml"/></Relationships>` },
    { name: 'ppt/presentation.xml', data: `<p:presentation xmlns:p="${p}" xmlns:r="${r}"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/></p:presentation>` },
    { name: 'ppt/_rels/presentation.xml.rels', data: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${r}/slide" Target="slides/slide1.xml"/></Relationships>` },
    { name: 'ppt/slides/slide1.xml', data: `<p:sld xmlns:p="${p}" xmlns:a="${a}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="标题"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>第一张幻灯片</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>` },
  ]);
}

const sheetSpec = () => ({ name: '经营数据', headers: ['项目', '金额', '备注'], rows: [
  ['中文收入', 12.5, 'A & B < C'], ['支出', -2, '=literal'], ['合计', { formula: 'SUM(B2:B3)', result: 10.5 }, null],
] });

test('DOCX create → Package → checkPackage → docxRead preserves all paragraph text', () => {
  const title = '中文标题 & <报告>', paragraphs = [' 前后空格 ', '中文、emoji 😀、特殊符号 < > & "', '', '最后一段'];
  const buffer = docxCreate({ title, paragraphs });
  assert.ok(Buffer.isBuffer(buffer));
  const pkg = Package.open(buffer);
  assert.deepEqual(checkPackage(pkg), []);
  assert.deepEqual(docxRead(pkg).blocks.map(block => block.text), [title, ...paragraphs]);
  assert.deepEqual(checkPackage(Package.open(docxCreate())), []);
  assert.throws(() => docxCreate({ paragraphs: ['\u0000'] }), /invalid XML/);
});

test('XLSX create and update preserve Chinese, numeric and formula cells across existing readers', async () => {
  const created = await xlsxCreate({ sheets: [sheetSpec(), { name: '第二页', cells: [{ cell: 'C3', value: '保留' }] }] });
  assert.equal(created.formulaRecalcNote, FORMULA_RECALC_NOTE);
  assert.ok(Buffer.isBuffer(created.buffer));
  const original = Buffer.from(created.buffer), pkg = Package.open(created.buffer);
  assert.deepEqual(checkPackage(pkg), []);
  const inventory = xlsxInventory(pkg);
  assert.deepEqual(inventory.sheets.map(({ name, formulas, rows }) => ({ name, formulas, rows })), [
    { name: '经营数据', formulas: 1, rows: 4 }, { name: '第二页', formulas: 0, rows: 1 },
  ]);
  assert.deepEqual(xlsxRead(pkg, '经营数据').rows, [
    { row: 1, cells: { A1: { v: '项目' }, B1: { v: '金额' }, C1: { v: '备注' } } },
    { row: 2, cells: { A2: { v: '中文收入' }, B2: { v: 12.5 }, C2: { v: 'A & B < C' } } },
    { row: 3, cells: { A3: { v: '支出' }, B3: { v: -2 }, C3: { v: '=literal' } } },
    { row: 4, cells: { A4: { v: '合计' }, B4: { f: 'SUM(B2:B3)', v: 10.5 } } },
  ]);
  const updated = await xlsxUpdate({ buffer: created.buffer, operations: [
    { sheet: '经营数据', cell: 'A1', value: '更新表头' }, { sheet: '经营数据', cell: 'B2', value: 20 },
    { sheet: '经营数据', cell: 'B4', value: { formula: '=SUM(B2:B3)' } },
  ] });
  assert.equal(updated.formulaRecalcNote, FORMULA_RECALC_NOTE);
  assert.deepEqual(created.buffer, original);
  const next = Package.open(updated.buffer), read = xlsxRead(next, '经营数据');
  assert.deepEqual(checkPackage(next), []);
  assert.equal(read.rows[0].cells.A1.v, '更新表头');
  assert.equal(read.rows[1].cells.B2.v, 20);
  assert.deepEqual(read.rows[3].cells.B4, { f: 'SUM(B2:B3)', v: 18 });
  assert.deepEqual(xlsxRead(next, '第二页'), xlsxRead(pkg, '第二页'));
});

test('XLSX rejects row, cell, text, sparse-address and merged-range budget violations', async () => {
  const budget = error => error.code === 'office/xlsx-budget-exceeded';
  await assert.rejects(xlsxCreate({ sheets: [{ name: 's', rows: Array(XLSX_WRITE_LIMITS.maxRows + 1).fill([]) }] }), budget);
  await assert.rejects(xlsxCreate({ sheets: [{ name: 's', rows: [Array(16_385).fill(1)] }] }), budget);
  await assert.rejects(xlsxCreate({ sheets: [{ name: 's', rows: [['x'.repeat(32_768)]] }] }), budget);
  await assert.rejects(xlsxCreate({ sheets: [{ name: 's', cells: [{ cell: 'A1048577', value: 1 }] }] }), budget);
  await assert.rejects(xlsxCreate({ sheets: [{ name: 's', rows: [[Infinity]] }] }), /finite numbers/);
  const { buffer } = await xlsxCreate({ sheets: [sheetSpec()] });
  await assert.rejects(xlsxUpdate({ buffer, operations: [{ sheet: '经营数据', cell: 'XFE1', value: 1 }] }), budget);
  await assert.rejects(xlsxUpdate({ buffer, operations: [{ sheet: '缺失', cell: 'A1', value: 1 }] }), /unknown sheet/);
  const pkg = Package.open(buffer);
  pkg.put('xl/worksheets/sheet1.xml', pkg.get('xl/worksheets/sheet1.xml').toString().replace('</worksheet>', '<mergeCells count="1"><mergeCell ref="A1:XFD10000"/></mergeCells></worksheet>'));
  await assert.rejects(xlsxUpdate({ buffer: pkg.save(), operations: [] }), budget);
});

test('PDF extracts real selectable text and identifies a blank page without a text layer', async () => {
  const buffer = pdfFixture(), original = Buffer.from(buffer);
  const result = await pdfExtractText(buffer);
  assert.match(result.text, /CrewLink office worker extracts real selectable PDF text\./);
  assert.equal(result.pageCount, 1); assert.equal(result.truncated, false); assert.equal(result.isScannedLikely, false);
  assert.deepEqual(buffer, original);
  const scanned = await pdfExtractText(pdfFixture(''));
  assert.equal(scanned.text, ''); assert.equal(scanned.pageCount, 1);
  assert.equal(scanned.isScannedLikely, true); assert.equal(scanned.notice, PDF_SCANNED_NOTICE);
  const short = await pdfExtractText(pdfFixture('tiny'));
  assert.equal(short.text, 'tiny');
  assert.equal(short.isScannedLikely, false);
});

test('PDF retains input and text limits across documents over 200 pages', async () => {
  const limited = await pdfExtractText(pdfFixture(), { maxOutputChars: 10 });
  assert.equal(limited.text.length, 10); assert.equal(limited.truncated, true); assert.equal(limited.isScannedLikely, false);
  await assert.rejects(pdfExtractText(Buffer.alloc(PDF_LIMITS.maxInputBytes + 1), { maxInputBytes: Number.MAX_SAFE_INTEGER }), error => error.code === 'office/pdf-input-limit');
  assert.equal((await pdfExtractText(pdfFixture('', 201))).pageCount, 201);
  assert.equal((await pdfExtractText(pdfFixture('', 200))).pageCount, 200);
  await assert.rejects(pdfExtractText(pdfFixture(), { maxOutputChars: NaN }), /Invalid/);
  await assert.rejects(pdfExtractText(Buffer.from('not a PDF')));
});

test('real isolated DocWorkerHost parses DOCX, XLSX and PDF concurrently with production RSS sampling', async t => {
  const host = new DocWorkerHost(); t.after(() => host.close());
  const docx = docxCreate({ title: '并发文档', paragraphs: ['隔离进程读取中文'] });
  const { buffer: xlsx } = await xlsxCreate({ sheets: [sheetSpec()] });
  const results = await Promise.all([
    host.parse({ kind: 'parse-docx', data: docx }), host.parse({ kind: 'parse-xlsx', data: xlsx }),
    host.parse({ kind: 'parse-pdf', data: pdfFixture() }),
  ]);
  assert.deepEqual(results[0].blocks.map(block => block.text), ['并发文档', '隔离进程读取中文']);
  assert.equal(results[1].sheets[0].rows[1].cells.A2.v, '中文收入');
  assert.equal(results[1].sheets[0].rows[3].cells.B4.f, 'SUM(B2:B3)');
  assert.match(results[2].text, /real selectable PDF text/);
  assert.equal(host.workerCount, 2);
});

test('worker preserves tracked changes, slide texts and all auto-dispatch extensions', async t => {
  const host = new DocWorkerHost(); t.after(() => host.close());
  const pkg = Package.open(docxCreate({ paragraphs: ['正文'] }));
  pkg.put('word/document.xml', pkg.get('word/document.xml').toString().replace('</w:p>', '<w:del w:id="1" w:author="甲"><w:r><w:delText>删除文本</w:delText></w:r></w:del><w:ins w:id="2" w:author="乙"><w:r><w:t>插入文本</w:t></w:r></w:ins></w:p>'));
  const doc = await host.parse({ kind: 'parse-docx', data: pkg.save() });
  assert.match(doc.blocks[0].text, /\{-删除文本 \(甲\)-\}/); assert.match(doc.blocks[0].text, /\{\+插入文本 \(乙\)\+\}/);
  const pptx = pptxFixture();
  assert.deepEqual(checkPackage(Package.open(pptx)), []);
  assert.deepEqual((await host.parse({ kind: 'parse-pptx', data: pptx })).slides[0].texts, ['第一张幻灯片']);
  const { buffer: xlsx } = await xlsxCreate({ sheets: [sheetSpec()] });
  const png = encodePng({ width: 1, height: 1, data: Buffer.from([1, 2, 3, 255]) });
  for (const [extension, data, field] of [['.DOCX', pkg.save(), 'blocks'], ['.xlsx', xlsx, 'sheets'], ['.pptx', pptx, 'slides'], ['.pdf', pdfFixture(''), 'notice'], ['.png', png, 'width'], ...['.md', '.markdown', '.txt', '.csv', '.tsv', '.json'].map(extension => [extension, Buffer.from('中文'), 'text'])]) {
    const result = await host.parse({ kind: 'parse-office-auto', filename: `文档${extension}`, data });
    assert.ok(result[field], `${extension}: ${field}`);
  }
  assert.equal((await host.parse({ kind: 'parse-office-auto', extension: '.txt', data: Buffer.from('extension') })).text, 'extension');
  for (const data of [Buffer.from('\ufeff中文'), Buffer.from('d6d0cec4','hex'),
    Buffer.from('\ufeff中文','utf16le'), Buffer.from('\ufeff中文','utf16le').swap16()]) {
    assert.equal((await host.parse({ kind:'parse-office-auto', extension:'.csv', data })).text, '中文');
  }
  await assert.rejects(host.parse({kind:'parse-text',data:Buffer.from('A\0B')}));
  assert.equal((await host.parse({ kind: 'parse-text', data: Buffer.from('别名') })).text, '别名');
  assert.deepEqual(await host.parse({ kind: 'validate-png', data: png }), { width: 1, height: 1 });
  assert.deepEqual(await host.parse({ kind: 'sleep', data: Buffer.alloc(0), options: { ms: 1 } }), { sleptMs: 1 });
  await assert.rejects(host.parse({ kind: 'parse-office-auto', filename: 'bad.exe', data: Buffer.alloc(0) }), error => error.code === 'doc/unsupported-kind');
});

test('worker bounds the complete serialized Office output and indicates truncation', async t => {
  const host = new DocWorkerHost(); t.after(() => host.close());
  const { buffer } = await xlsxCreate({ sheets: [{ name: '很长', rows: Array.from({ length: 40 }, () => ['中"\\'.repeat(1000)]) }] });
  const result = await host.parse({ kind: 'parse-xlsx', data: buffer, options: { maxOutputChars: 1000 } });
  assert.equal(result.truncated, true); assert.ok(JSON.stringify(result).length <= 1000);
  const text = await host.parse({ kind: 'parse-text', data: Buffer.from('x'.repeat(600_000)), options: { maxOutputChars: 999_999 } });
  assert.equal(text.truncated, true); assert.ok(JSON.stringify(text).length <= 500_000);
});

test('worker rejects real ZIP/PNG bombs and serves a legal document after each rejection', async t => {
  const host = new DocWorkerHost(); t.after(() => host.close());
  const zip = writeZip([{ name: 'bomb', data: Buffer.alloc(11 * 1024 * 1024) }]);
  const valid = docxCreate({ paragraphs: ['宿主继续正常服务'] });
  for (const request of [
    { kind: 'parse-docx', data: zip }, { kind: 'parse-xlsx', data: zip }, { kind: 'parse-pptx', data: zip },
    { kind: 'parse-office-auto', filename: 'bomb.docx', data: zip },
    { kind: 'validate-png', data: pngBomb() }, { kind: 'parse-office-auto', filename: 'bomb.png', data: pngBomb() },
  ]) {
    await assert.rejects(host.parse(request), error => error.code === (request.kind === 'validate-png' || request.filename === 'bomb.png' ? 'doc/png-idat-exceeded' : 'doc/zip-ratio-exceeded'));
    assert.equal((await host.parse({ kind: 'parse-docx', data: valid })).blocks[0].text, '宿主继续正常服务');
  }
});

test('XLSX direct edit retires obsolete calculation order and retains workbook settings', async () => {
  const { buffer } = await xlsxCreate({ sheets: [sheetSpec()] });
  const pkg = Package.open(buffer);
  const workbook = 'xl/workbook.xml', chain = 'xl/calcChain.xml';
  pkg.put(workbook, pkg.get(workbook).toString().replace('<calcPr ', '<calcPr iterate="1" '));
  pkg.put(chain, '<calcChain xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><c r="B4" i="1"/></calcChain>');
  pkg.override(chain, 'application/vnd.openxmlformats-officedocument.spreadsheetml.calcChain+xml');
  pkg.relsOf(workbook).set('rIdCalc', { id:'rIdCalc', type:'http://schemas.openxmlformats.org/officeDocument/2006/relationships/calcChain',
    target:'calcChain.xml',mode:'Internal' });
  const revised = await xlsxUpdate({ buffer:pkg.save(), operations:[
    { sheet:'经营数据',cell:'B4',value:null }, { sheet:'经营数据',cell:'D4',formula:'SUM(B2:B3)' },
  ] });
  const result = Package.open(revised.buffer);
  assert.deepEqual(checkPackage(result),[]);
  assert.equal(result.has(chain),false);
  assert.equal(result.relsOf(workbook).has('rIdCalc'),false);
  assert.match(result.get(workbook).toString(),/iterate="1"/);
  const row = xlsxRead(result,'经营数据').rows.at(-1);
  assert.deepEqual(row.cells.B4,{});
  assert.deepEqual(row.cells.D4,{f:'SUM(B2:B3)',v:10.5});
});

test('worker pages reach late Office blocks and span PDF page breaks without clipping the continuation', async t=>{
  const host=new DocWorkerHost();
  t.after(()=>host.close());
  const pkg=Package.open(docxCreate({paragraphs:['开头','长正文','末段']}));
  pkg.put('word/document.xml',pkg.get('word/document.xml').toString().replace('长正文','字'.repeat(510000)));
  const docx=pkg.save();
  const read=(kind,data,offset,limit)=>host.parse({kind,data,options:{offset,limit}});
  const first=await read('parse-docx',docx,0,500000);
  assert.equal(first.truncated,true);
  assert.ok(first.nextOffset>0 && JSON.stringify(first).length<=500000);
  const last=await read('parse-docx',docx,first.nextOffset,500000);
  assert.equal(last.nextOffset,null);
  assert.equal(first.totalChars,first.text.length+last.text.length);
  assert.equal(JSON.parse(first.text+last.text).blocks.at(-1).text,'末段');
  const pdf=pdfFixture('sample',3);
  const a=await read('parse-pdf',pdf,0,8),b=await read('parse-pdf',pdf,a.nextOffset,100);
  assert.equal(a.text+b.text,'sample\nsample\nsample');
  assert.deepEqual([a.nextOffset,b.offset,b.totalChars,b.nextOffset],[8,8,20,null]);
});
