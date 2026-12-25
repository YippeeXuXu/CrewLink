import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, symlinkSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import ExcelJS from 'exceljs';
import { Package, checkPackage, encodePng, pptxSlides, elementsOf, xlsxRead } from '../packages/office/index.js';
import { createCrewLinkRuntime, sha256 } from '../packages/runtime/index.mjs';
import { prepareOfficeDeliverable } from '../packages/runtime/delivery-office.mjs';
import { deliveryHandlers, DELIVERY_SCHEMAS } from '../electron/delivery-routes.mjs';
import { validateSchema } from '../electron/ipc-router.mjs';
import { DocWorkerHost } from '../electron/doc-worker-host.mjs';
import { projectDeliveryPaths } from '../packages/shared/delivery-reference.js';

const owner = { kind: 'local-owner', callerId: 'owner' };
const writer = { kind: 'local-employee', callerId: 'runtime', employeeId: 'steward' };
function fixture(t, native = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'crewlink-delivery-test-'))), dataDir = join(root, 'data');
  const worker = new DocWorkerHost({ sampleRss: async () => 1 });
  const runtime = createCrewLinkRuntime({ dataDir, docWorkerHost: worker });
  runtime.initialize(owner);
  const store = runtime.workspaceStore;
  for (const id of ['a', 'b']) {
    const localDir = join(root, id); mkdirSync(localDir);
    store.createProject({ id, localDir }, owner);
  }
  const visibleRoomMessages = roomId => store.visibleMessages(roomId, owner);
  const options = { runtime, actor: owner, docWorkerHost: worker, dataDir, visibleRoomMessages, ...native };
  const facade = deliveryHandlers(options);
  t.after(async () => { facade.close(); await runtime.close(); rmSync(root, { recursive: true, force: true }); });
  const append = (roomId, id, text, attachments = []) => store.appendMessage({
    roomId, messageId: id, text, role: 'assistant', visibilityScope: 'file_read_required',
    audience: ['local-owner:owner'], fileIds: [roomId], attachments,
  }, writer);
  const call = (route, input) => facade.handlers[route](validateSchema(input, DELIVERY_SCHEMAS[route]));
  const create = ({ roomId = 'a', relPath, data, source, uploadId }) =>
    runtime.fileGateway.createDeliverable({ projectId: roomId, relPath, actor: owner, uploadId, data, sha256: sha256(data), source });
  const office = (relPath, office) => prepareOfficeDeliverable({
    docWorkerHost: worker, fileGateway: runtime.fileGateway, options: { projectId: 'a', actor: owner }, relPath, office,
  });
  return { root, runtime, worker, append, call, create, office };
}

test('project filename extraction recognizes bounded local references without treating web paths as project files', () => {
  assert.deepEqual(projectDeliveryPaths([
    '交付文件：`deliverables/经 营汇总.xlsx`',
    '[文件](deliverables/人%20员名单.docx)',
    '原件 deliverables/数据.csv。',
    'https://example.com/deliverables/外站.pdf',
    '`deliverables/../凭据.pdf`',
    '`deliverables/LPT1.pdf`',
  ].join('\n')), ['deliverables/经 营汇总.xlsx', 'deliverables/人 员名单.docx', 'deliverables/数据.csv']);
});

test('project snapshots are captured before first open and bound to their path and room',async t=>{
  const f=fixture(t);
  const first=await f.create({relPath:'原件.md',data:'初稿',uploadId:'original'});
  const second=await f.create({relPath:'新版.md',data:'二稿',uploadId:'revised',source:{relPath:first.relPath,sha256:first.sha256}});
  const target={roomId:'a',kind:'project-file',relPath:first.relPath};
  writeFileSync(join(f.root,'a',first.relPath),'替换');
  const pinned=await f.call('delivery:resolve',target);
  assert.equal(pinned.sha256,first.sha256);
  assert.equal((await f.call('delivery:resolve',{...target,relPath:second.relPath})).versionNumber,2);
  for (const patch of [{roomId:'b'},{relPath:second.relPath}]) {
    await assert.rejects(f.call('delivery:resolve',{...target,...patch,versionId:pinned.versionId}),{code:'delivery/not-found'});
  }
  assert.throws(()=>f.call('delivery:save',{...target,path:'/untrusted'}),{code:'ipc/invalid-payload'});
});

test('legacy import without fingerprint or snapshot never opens a same-size replacement',async t=>{
  const opened=[],f=fixture(t,{openPath:path=>opened.push(path)});
  const relPath='旧稿.txt';
  await f.runtime.fileGateway.importProjectFile({actor:owner,projectId:'a',relPath,data:Buffer.from('旧稿')});
  const db=new DatabaseSync(join(f.root,'data','uploads.sqlite'));
  db.exec("UPDATE uploads SET data=json_remove(data,'$.sha256')"); db.close();
  const versions=new DatabaseSync(join(f.root,'data','delivery.sqlite'));
  versions.exec('DELETE FROM delivery_versions'); versions.close();
  writeFileSync(join(f.root,'a',relPath),'新稿');
  await assert.rejects(f.call('deliverables:openWith',{roomId:'a',kind:'project-file',relPath}),{code:'delivery/unverified-original'});
  assert.deepEqual(opened,[]);
  assert.equal(f.runtime.fileGateway.projectFileHistory({projectId:'a',actor:owner})[0].path,relPath);
});

test('rebinding separates same-name versions, origins and unscoped legacy receipts', async t => {
  const { root, runtime, create, call } = fixture(t);
  const options = { projectId:'a', actor:owner };
  const first = await create({ relPath:'初稿.md', data:'初稿', uploadId:'first' });
  const source = { relPath:first.relPath, sha256:first.sha256 };
  const { relPath } = await create({ relPath:'定稿.md', data:'定稿', source, uploadId:'second' });
  const origin = () => runtime.fileGateway.getDeliverableOrigin({ ...options, relPath });
  const target = { roomId:'a', kind:'project-file', relPath };
  const before = await call('delivery:resolve', target);
  assert.deepEqual(origin().source, source);
  const db = new DatabaseSync(join(root, 'data', 'uploads.sqlite'));
  try { db.exec("UPDATE uploads SET data=json_remove(data,'$.directoryHash') WHERE upload_id='first'"); }
  finally { db.close(); }
  await runtime.workspaceStore.updateProject('a', { localDir:join(root, 'b') }, owner);
  assert.deepEqual(runtime.fileGateway.projectFileHistory(options), []);
  assert.equal(origin(), null);
  await create({ relPath:'初稿.md', data:'另一份初稿', uploadId:'other-first' });
  const samePath = await call('delivery:resolve', { ...target, relPath:first.relPath });
  assert.notEqual(samePath.versionId, before.versionId);
  assert.equal(samePath.versionNumber, 1);
  await create({ relPath:'定稿.md', data:'另一份定稿', uploadId:'third' });
  const after = await call('delivery:resolve', target);
  assert.notEqual(after.versionId, before.versionId);
  assert.equal(after.versionNumber, 1);
  await assert.rejects(call('delivery:resolve', { ...target, versionId:before.versionId }), { code:'delivery/not-found' });
  await runtime.workspaceStore.updateProject('a', { localDir:join(root, 'a') }, owner);
  assert.deepEqual(origin().source, source);
  assert.equal((await call('delivery:resolve', target)).versionId, before.versionId);
});

test('Office generation and revision use worker bytes with spreadsheet formulas and real native-format slide structure', async t => {
  const f = fixture(t);
  const books = ['deliverables/经营表.xlsx', 'deliverables/经营表修订.xlsx'];
  const xlsx = await f.office(books[0], { format:'xlsx', sheets:[{ name:'经营', rows:[['项目','人数'], ['采购',12], ['零售',8], ['合计',{ formula:'SUM(B2:B3)', result:2000 }]] }] });
  await f.create({ relPath:books[0], uploadId:'book', ...xlsx });
  const updated = await f.office(books[1], { format:'xlsx', sourcePath:books[0], cells:[{ sheet:'经营', cell:'B2', value:30 }] });
  await f.create({ relPath:books[1], uploadId:'book-revision', ...updated });
  const table = await f.worker.parse({ kind:'parse-xlsx', data:updated.data });
  assert.equal(table.sheets[0].rows[1].cells.B2.v, 30);
  assert.deepEqual(table.sheets[0].rows[3].cells.B4, { f: 'SUM(B2:B3)', v: 38 });
  const original = (await f.worker.parse({ kind:'parse-xlsx', data:xlsx.data })).sheets[0].rows;
  assert.equal(original[1].cells.B2.v, 12);
  assert.deepEqual(original[3].cells.B4, { f:'SUM(B2:B3)', v:20 });
  await assert.rejects(f.office(books[0], { format:'xlsx', sheets:[{ name:'经营', rows:[[{ formula:'WEBSERVICE("https://example.com")' }]] }] }), { code:'doc/invalid-request' });
  await assert.rejects(f.office(books[0], { format:'xlsx', sourcePath:books[0], cells:[{ sheet:'经营', cell:'B2', value:3 }] }), { code:'delivery/invalid-office-target' });
  const decks = ['deliverables/经营汇报.pptx', 'deliverables/经营汇报修订.pptx'];
  const deck = await f.office(decks[0], { format:'pptx', slides:[{ title:'汇报', bullets:['确认来源'] }, { title:'行动', bullets:['跟进动作'] }] });
  await f.create({ relPath:decks[0], uploadId:'deck', ...deck });
  const updatedDeck = await f.office(decks[1], { format:'pptx', sourcePath:decks[0], replacements:[{ find:'跟进动作', text:'安排复盘' }] });
  const slides = await f.worker.parse({ kind:'parse-pptx', data:updatedDeck.data });
  assert.deepEqual(slides.slides.map(slide => slide.texts), [['汇报','• 确认来源'],['行动','• 安排复盘']]);
  writeFileSync(join(f.root, 'a', decks[0]), Buffer.from('source-changed'));
  await assert.rejects(f.create({ relPath:decks[1], uploadId:'deck-revision', ...updatedDeck }), { code:'file/external-modification-detected' });
});

test('rich copy, DOCX export and PDF export keep their format through strict IPC and native save selection', async t => {
  const clipboard = [];
  let destination, printHtml;
  const f = fixture(t, {
    writeRichClipboard: value => clipboard.push(value),
    pickSavePath: () => destination,
    printPdf: html => { printHtml = html; return Buffer.from('%PDF-stub'); },
  });
  f.append('a', 'source', '标题、要点与链接');
  const markup = [
    { tag:'h1' }, { tag:'text', value:'标题' }, { tag:'h1', close:true },
    { tag:'p' }, { tag:'strong' }, { tag:'text', value:'<要点>' }, { tag:'strong', close:true },
    { tag:'a', value:'javascript:alert(1)' }, { tag:'text', value:'来源' }, { tag:'a', close:true }, { tag:'p', close:true },
  ];
  const input = { roomId:'a', messageId:'source', markup };
  await f.call('delivery:copy', { ...input, format:'plain' });
  await f.call('delivery:copy', { ...input, format:'rich' });
  assert.deepEqual(clipboard[0], { text:'标题\n<要点>来源' });
  assert.match(clipboard[1].html, /<h1>标题<\/h1><p><strong>&lt;要点&gt;<\/strong><a>来源<\/a>/);
  assert.doesNotMatch(clipboard[1].html, /javascript:/);
  assert.throws(() => f.call('delivery:copy', { ...input, format:'rich', markup:[{ tag:'script' }] }), { code:'ipc/invalid-payload' });
  assert.deepEqual(await f.call('delivery:export', { ...input, format:'docx' }), { cancelled:true });
  destination = join(f.root, 'native.docx');
  assert.deepEqual(await f.call('delivery:export', { ...input, format:'docx' }), { name:'native.docx', cancelled:false });
  const word = await f.worker.parse({ kind:'parse-docx', data:readFileSync(destination) });
  assert.deepEqual(word.blocks.map(block => block.text), ['标题', '<要点>来源']);
  destination = join(f.root, 'native.pdf');
  await f.call('delivery:export', { ...input, format:'pdf' });
  assert.match(printHtml, /size: A4/);
  assert.doesNotMatch(printHtml, /<script|javascript:/);
});

test('reserved extensions reject text, malformed bytes and a different Office format before dispatch or publication', async t => {
  const f = fixture(t);
  const { fileGateway } = f.runtime;
  const text = '{"paragraphs":["伪造正文"]}';
  const dispatched = [];
  for (const extension of ['DOCX', 'xlsx', 'PpTx', 'pdf']) {
    const relPath = 'probe_check.' + extension;
    const request = { actor: owner, projectId: 'a', relPath, onDispatched: () => dispatched.push(relPath) };
    await assert.rejects(fileGateway.writeProjectFile({ ...request, text }), /create_deliverable.*office/);
    await assert.rejects(fileGateway.createDeliverable({ ...request, data: text, sha256: sha256(text), uploadId: extension }), /create_deliverable.*office/);
    await assert.rejects(fileGateway.createDeliverable({ ...request, data: Buffer.from(text), sha256: sha256(text), uploadId: extension }),
      error => error.code.startsWith('doc/'));
  }
  const word = await f.office('真实.docx', { format: 'docx', paragraphs: ['正文'] });
  await assert.rejects(f.create({ ...word, relPath: '错误.xlsx', uploadId: 'wrong-format' }));
  assert.deepEqual(dispatched, []);
  assert.deepEqual(await fileGateway.listProjectFiles({ projectId: 'a', actor: owner }), []);
  assert.equal((await f.create({ ...word, uploadId: 'DOCX' })).status, 'committed');
});

test('revision cannot silently switch an annotated snapshot to newer bytes at the same path', async t => {
  const f = fixture(t);
  const filePath = 'deliverables/批注原稿.docx';
  const original = await f.office(filePath, { format:'docx', paragraphs:['旧版正文'] });
  const receipt = await f.create({ ...original, uploadId:'annotated' });
  const changed = await f.office('外部修改.docx', { format:'docx', paragraphs:['外部正文'] });
  writeFileSync(join(f.root, 'a', filePath), changed.data);
  await assert.rejects(prepareOfficeDeliverable({
    fileGateway:f.runtime.fileGateway, docWorkerHost:f.worker, relPath:'修订.docx',
    options:{ projectId:'a', actor:owner, returnReference:{ filePath, versionNumber:1, sha256:receipt.sha256 } },
    office:{ format:'docx', sourcePath:filePath, title:'修订版', replacements:[{ find:'正文', text:'内容' }] },
  }), { code:'delivery/original-changed' });
});

test('owner imports archive unparseable Office originals while replacements still validate the exact bytes', async t => {
  const f = fixture(t), gateway = f.runtime.fileGateway;
  const options = { projectId: 'a', actor: owner };
  const bad = Buffer.from('这不是 Office 文件');
  const plain = await f.create({ relPath: 'plain.txt', data: bad, uploadId: 'plain' });
  const original = await f.office('原稿.docx', { format: 'docx', paragraphs: ['初稿'] });
  const revision = await f.office('另存.docx', { format: 'docx', paragraphs: ['修订'] });
  const request = relPath => ({ ...options, relPath, deliverablePath: plain.relPath, expectedSha256: sha256(original.data),
    expectedMtimeMs: statSync(join(f.root, 'a', relPath)).mtimeMs, expectedSize: original.data.length });
  for (const ext of ['DoCx', 'xLSX', 'PPtx', 'PDF']) {
    const relPath = '原稿.' + ext, path = join(f.root, 'a', relPath);
    const receipt = await gateway.importProjectFile({ ...options, relPath, data: bad });
    assert.equal(receipt.sha256, sha256(bad));
    assert.deepEqual(readFileSync(path), bad);
    const view = await f.call('delivery:resolve', {roomId:'a',kind:'project-file',relPath});
    assert.equal(view.sha256, receipt.sha256);
    writeFileSync(path, original.data);
    await assert.rejects(gateway.replaceOriginalWithConfirm(request(relPath)), error => error.code.startsWith('doc/'));
    assert.equal(sha256(readFileSync(path)), sha256(original.data));
  }
  const delivery = await f.create({ ...revision, uploadId: 'good' });
  const replacement = { ...request('原稿.DoCx'), deliverablePath: delivery.relPath };
  const parse = f.worker.parse.bind(f.worker);
  f.worker.parse = async input => {
    const result = await parse(input);
    writeFileSync(join(f.root, 'a', delivery.relPath), bad);
    return result;
  };
  await assert.rejects(gateway.replaceOriginalWithConfirm(replacement), { code: 'file/external-modification-detected' });
  assert.equal(sha256(readFileSync(join(f.root, 'a', replacement.relPath))), replacement.expectedSha256);
  f.worker.parse = parse;
  writeFileSync(join(f.root, 'a', delivery.relPath), revision.data);
  assert.equal((await gateway.replaceOriginalWithConfirm(replacement)).sha256, delivery.sha256);
});

test('case and Unicode variants on macOS and Windows preserve the returned file identity', async () => {
  const { sameDeliveryPath } = await import('../packages/runtime/delivery-office.mjs');
  const filePath = 'deliverables/Résumé.docx', sourcePath = 'DELIVERABLES/Re\u0301sume\u0301.DOCX';
  for (const platform of ['darwin','win32']) assert.equal(sameDeliveryPath(sourcePath, filePath, platform), true);
  assert.equal(sameDeliveryPath(sourcePath, filePath, 'linux'), false);
  const changed = process.platform === 'darwin' || process.platform === 'win32' ? sourcePath : filePath;
  await assert.rejects(prepareOfficeDeliverable({
    fileGateway:{ readProjectBytes:async () => ({sha256:'changed'}) },
    docWorkerHost:{ parse:() => assert.fail('changed source reached document generator') },
    relPath:'修订.docx', options:{ returnReference:{ filePath, sha256:'original' } },
    office:{ format:'docx', sourcePath:changed, replacements:[{find:'一', text:'二'}] },
  }), {code:'delivery/original-changed'});
});

test('worker patches original workbook parts and recalculates stale formula caches, including references from other sheets', async t=>{
  const f=fixture(t);
  const book=new ExcelJS.Workbook(), first=book.addWorksheet('明细'), totals=book.addWorksheet('汇总');
  const hidden=book.addWorksheet('存档',{state:'hidden'});
  hidden.getCell('A1').value='原始数据';
  first.getColumn('B').width=29.25;
  first.getRow(2).height=31;
  first.mergeCells('D2:E2');
  first.getCell('D2').value='合并保留';
  first.getCell('B2').value=10;
  first.getCell('B2').numFmt='#,##0.00';
  first.getCell('B2').font={bold:true,color:{argb:'FF008844'}};
  first.getCell('B4').value={formula:'SUM(B2:B3)',result:999};
  totals.getCell('A1').value={formula:"'明细'!B4*2",result:1998};
  const source=Package.open(Buffer.from(await book.xlsx.writeBuffer()));
  source.put('xl/workbook.xml',source.get('xl/workbook.xml').toString().replace(/<calcPr[^>]*\/>/,''));
  source.put('customXml/item1.xml','<settings keep="true"/>');
  const sourcePath='deliverables/格式.xlsx', data=source.save();
  await f.create({relPath:'格式.xlsx',data,uploadId:'format-book'});
  const edit=cells=>f.office('格式修订.xlsx',{format:'xlsx',sourcePath,cells});
  const {data:bytes}=await edit([
    {sheet:'明细',cell:'B2',value:15},{sheet:'明细',cell:'B3',formula:'=B2+1'},
    {sheet:'明细',cell:'C2',value:' =literal & < > '},{sheet:'明细',cell:'F6',value:true},
    {sheet:'汇总',cell:'B1',value:{formula:'SUM(A1:A1)',result:2000}},
  ]);
  const after=Package.open(Buffer.from(bytes));
  assert.deepEqual(checkPackage(after),[]);
  for (const part of source.parts) {
    if (['xl/workbook.xml','xl/worksheets/sheet1.xml','xl/worksheets/sheet2.xml'].includes(part)) continue;
    assert.deepEqual(after.get(part),source.get(part),part);
  }
  assert.match(after.get('xl/workbook.xml').toString(),/<calcPr[^>]*fullCalcOnLoad="1"[^>]*forceFullCalc="1"/);
  assert.match(after.get('xl/worksheets/sheet1.xml').toString(),/<dimension ref="B2:F6"/);
  const detail=xlsxRead(after,'明细');
  assert.deepEqual(detail.rows.map(row=>row.row),[2,3,4,6]);
  assert.deepEqual(detail.rows[0].cells.B2,{v:15});
  assert.deepEqual(detail.rows[0].cells.C2,{v:' =literal & < > '});
  assert.deepEqual(detail.rows[1].cells.B3,{f:'B2+1',v:16});
  assert.deepEqual(detail.rows[2].cells.B4,{f:'SUM(B2:B3)',v:31});
  assert.deepEqual(detail.rows[3].cells.F6,{v:true});
  assert.deepEqual(xlsxRead(after,'汇总').rows[0].cells,{A1:{f:"'明细'!B4*2",v:62},B1:{f:'SUM(A1:A1)',v:62}});
  const reopened=new ExcelJS.Workbook();
  await reopened.xlsx.load(bytes);
  const sheet=reopened.getWorksheet('明细');
  assert.equal(sheet.getColumn('B').width,29.25);
  assert.equal(sheet.getRow(2).height,31);
  assert.equal(sheet.getCell('B2').font.bold,true);
  assert.equal(sheet.getCell('B2').numFmt,'#,##0.00');
  assert.equal(sheet.getCell('E2').master.address,'D2');
  assert.equal(reopened.getWorksheet('存档').state,'hidden');
  assert.deepEqual(readFileSync(join(f.root,'a',sourcePath)),data);
  for (const change of [{formula:'WEBSERVICE("https://example.org")'},{formula:'SUM(A1)',value:3},{formula:'='}]) {
    await assert.rejects(edit([{sheet:'明细',cell:'B2',...change}]),{code:'doc/invalid-request'});
  }
});

test('PPTX revisions follow displayed order, edit split runs and speaker notes, and retain all master/layout/media and coordinates',async t=>{
  const f=fixture(t), sourcePath='deliverables/演示.pptx';
  const deck=await f.office(sourcePath,{format:'pptx',slides:[{title:'季度汇报',bullets:['第一份']},{title:'季度汇报',bullets:['第二份']}]});
  const pkg=Package.open(Buffer.from(deck.data));
  pptxSlides(pkg,[2,1]);
  const part='ppt/slides/slide1.xml';
  const picture='<p:pic><p:nvPicPr><p:cNvPr id="4" name="示例图"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId2"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm><a:off x="130" y="240"/><a:ext cx="350" cy="460"/></a:xfrm></p:spPr></p:pic>';
  pkg.put(part,pkg.get(part).toString().replace('季度汇报','季</a:t></a:r><a:r><a:rPr i="1"/><a:t>度汇报').replace('</p:spTree>',picture+'</p:spTree>'));
  pkg.put('ppt/media/example.png',encodePng({width:1,height:1,data:Buffer.from([8,27,93,255])}));
  pkg.override('ppt/media/example.png','image/png');
  pkg.relsOf(part).set('rId2',{id:'rId2',type:'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image',target:'../media/example.png',mode:'Internal'});
  const data=pkg.save();
  await f.create({relPath:'演示.pptx',uploadId:'slides-original',data});
  const edit=slideEdits=>f.office('演示修订.pptx',{format:'pptx',sourcePath,slideEdits});
  const revision=await edit([{slide:2,replacements:[{find:'季度汇',text:'本年 & <总>'}],note:'需要说明\n销售口径'}]);
  await f.create({...revision,uploadId:'slides-revision'});
  const result=Package.open(Buffer.from(revision.data));
  assert.deepEqual(checkPackage(result),[]);
  const coordinates=archive=>elementsOf(archive.xml(part).documentElement,'a:xfrm').map(node=>node.children.map(item=>item.attributes));
  assert.deepEqual(coordinates(result),coordinates(pkg));
  assert.match(result.get(part).toString(),/<a:rPr i="1"\/><a:t>报<\/a:t>/);
  for (const name of pkg.parts) {
    if (/^ppt\/(?:slideMasters|slideLayouts|theme|media)\//.test(name) || name==='ppt/slides/slide2.xml') {
      assert.deepEqual(result.get(name),pkg.get(name),name);
    }
  }
  const preview=await f.worker.parse({kind:'parse-pptx',data:revision.data});
  assert.deepEqual(preview.slides.map(slide=>[slide.texts.join(''),slide.notes]),[
    ['季度汇报• 第二份',''],['本年 & <总>报• 第一份','需要说明\n销售口径']]);
  const next=await f.office('演示终稿.pptx',{format:'pptx',sourcePath:'deliverables/演示修订.pptx',
    slideEdits:[{slide:2,note:'已核对'},{slide:1,note:'开场'}]});
  const final=Package.open(Buffer.from(next.data));
  assert.deepEqual(checkPackage(final),[]);
  assert.deepEqual(final.get('ppt/notesMasters/notesMaster1.xml'),result.get('ppt/notesMasters/notesMaster1.xml'));
  assert.deepEqual(final.get(part),result.get(part));
  assert.deepEqual((await f.worker.parse({kind:'parse-pptx',data:next.data})).slides.map(slide=>slide.notes),['开场','已核对']);
  for (const invalid of [{slide:0,note:'无效'},{slide:1.5,note:'无效'},{slide:3,note:'越界'},{slide:1}]) {
    await assert.rejects(edit([invalid]),{code:'doc/invalid-request'});
  }
  await assert.rejects(edit([{slide:1,replacements:[{find:'第一份',text:'不应跨页'}]}]),{code:'doc/edit-text-not-found'});
  assert.deepEqual(readFileSync(join(f.root,'a',sourcePath)),data);
});

test('bound absolute paths, recursive subtrees and workspace previews use the same file boundary', async t => {
  const revealed = [], f = fixture(t, { revealFile: path => revealed.push(path) });
  const gateway = f.runtime.fileGateway, root = join(f.root,'a'), options = { actor:owner, projectId:'a' };
  const file = '团队任务总表.md', nested = 'md/0/1/README.md';
  for (const relPath of [file, nested]) {
    const path = join(root, relPath);
    await gateway.writeProjectFile({ ...options, relPath:path, text:'# 任务清单' });
    assert.equal((await gateway.readProjectFile({ ...options, relPath:path })).relPath,relPath);
    const target = { roomId:'a', kind:'project-file', relPath };
    const view = await f.call('delivery:resolve', target);
    assert.equal(view.sha256,sha256('# 任务清单'));
    await f.call('deliverables:reveal',{...target,versionId:view.versionId});
    f.append('a',view.versionId,'查看 `' + relPath + '`');
    assert.equal((await f.call('delivery:resolve', { ...target, messageId:view.versionId })).versionId,view.versionId);
  }
  assert.deepEqual(revealed,[join(root,file),join(root,nested)]);
  for (const relPath of ['md/',join(root,'md'), 'md/0/', 'md/0/1/']) {
    const files = await gateway.listProjectFiles({ ...options, relPath });
    assert.ok(files.some(row => row.path === nested));
    assert.ok(!files.some(row => row.path === file));
  }
  symlinkSync(join(f.root,'b'),join(root,'escape'));
  for (const relPath of [join(f.root,'b','x.md'),root+'-other/x.md',root+'/../b/x.md',join(root,'escape','x.md'),join(root,'.ssh','x.md')]) {
    await assert.rejects(async () => gateway.writeProjectFile({ ...options,relPath,text:'x' }), /file\/(unsafe|protected)-path/);
    await assert.rejects(async () => gateway.readProjectFile({ ...options,relPath }), /file\/(unsafe|protected)-path/);
  }
});

test('originals remain readable after a preview timeout, with no parser in the import path', async t=>{
  const f=fixture(t), gateway=f.runtime.fileGateway, data=Buffer.from('saved before parsing');
  const request={actor:owner,projectId:'a',relPath:'原件.docx'};
  let parses=0;
  f.worker.parse=async()=>{parses++;throw Object.assign(new Error(),{code:'doc/timeout'});};
  await gateway.importProjectFile({...request,data});
  assert.equal(parses,0);
  const preview=await gateway.readProjectFile(request);
  assert.equal(preview.extractionStatus,'unavailable');
  assert.equal(preview.text,'已保存原件，暂不可预览');
  assert.deepEqual((await gateway.readProjectBytes(request)).data,data);
  const attachment=await f.runtime.attachments.stage('a',{path:join(f.root,'a',request.relPath)},owner);
  assert.equal(attachment.extractionStatus,'unavailable');
  assert.deepEqual(f.runtime.attachments.readBytes('a',attachment.id,owner).data,data);
  assert.equal(parses,2);
});

test('existing native names are readable, previewable and attachable while writes stay portable', {skip:process.platform==='win32'}, async t => {
  const f=fixture(t), gateway=f.runtime.fileGateway;
  const options={projectId:'a',actor:owner};
  const data=(await f.office('plan.xlsx',{format:'xlsx',sheets:[{name:'计划',rows:[['预算']]}]})).data;
  const cases=[['Q1计划?.xlsx',data,'预算'],['CON.txt',Buffer.from('已有文件'),'已有文件']];
  for (const [relPath,bytes,expected] of cases) {
    const path=join(f.root,'a',relPath);
    writeFileSync(path,bytes);
    assert.ok((await gateway.readProjectFile({...options,relPath})).text.includes(expected));
    await assert.rejects(f.call('delivery:resolve',{roomId:'a',kind:'project-file',relPath}),{code:'delivery/unverified-original'});
    const [attachment]=await f.runtime.attachments.prepare('a',[{path}],owner);
    assert.equal(attachment.name,relPath);
    assert.ok(attachment.text.includes(expected));
    assert.throws(()=>gateway.writeProjectFile({...options,relPath,text:'覆盖'}),{code:'file/unsafe-path'});
    assert.deepEqual(readFileSync(path),bytes);
  }
  assert.deepEqual((await gateway.listProjectFiles(options)).map(row=>row.path).sort(), cases.map(([name])=>name).sort());
});

test('chat attachments extract real slides, GBK TSV and BOM Markdown without indexing binary text', async t => {
  const f=fixture(t);
  const deck=await f.office('slides.pptx',{format:'pptx',slides:[{title:'季度小结',bullets:['下周安排']}]});
  for(const [name,bytes,expected] of [
    ['slides.pptx',deck.data,'下周安排'],['data.tsv',Buffer.from('d6d009cec4','hex'),'中\t文'],
    ['notes.markdown',Buffer.from('\ufeff# 概要','utf16le'),'# 概要'],['binary.txt',Buffer.from([1,0,2]),''],
  ]) {
    const path=join(f.root,name);
    writeFileSync(path,bytes);
    const file=await f.runtime.attachments.stage('a',{path},owner);
    assert.equal(file.extractionStatus,expected?'ready':'unavailable');
    if (name.endsWith('.pptx')) assert.ok(file.text.includes(expected));
    else assert.equal(file.text,expected);
    assert.deepEqual(f.runtime.attachments.readBytes('a',file.id,owner).data,Buffer.from(bytes));
  }
});

test('Excel tools accept over ten thousand rows and common formulas while rejecting external and executable calls',async t=>{
  const f=fixture(t);
  const formulas=['LEFT(A1,2)','IFNA(A1,0)','SUMPRODUCT(A1:B3)','CONCAT(A1,B1)','TEXT(A1,"0.00")','ROUNDUP(A1,2)','rounddown(A1,2)','IFERROR(A1,0)','VLOOKUP(A1,A1:B2,2,0)',
    'XLOOKUP(A1,A1:A2,B1:B2)','INDEX(A1:B2,MATCH(1,A1:A2,0),1)'];
  const rows=Array.from({length:10000},(_,i)=>[i+1]);
  rows.push(formulas.map(formula=>({formula})));
  const book=rows=>f.office('report.xlsx',{format:'xlsx',sheets:[{name:'明细',rows}]});
  const {data}=await book(rows);
  const workbook=new ExcelJS.Workbook();
  await workbook.xlsx.load(data);
  assert.deepEqual(workbook.worksheets[0].getRow(10001).values.slice(1).map(cell=>cell.formula),formulas);
  for (const formula of ['[file.xlsx]Sheet1!A1','IFERROR(WEBSERVICE("x"),0)','EXEC("x")','HYPERLINK("https://example.org")']) {
    await assert.rejects(book([[{formula}]]),{code:'doc/invalid-request'});
  }
});

test('joined project historical snapshots follow the live download grant', async t => {
  let picks = 0;
  const opened = [];
  const f = fixture(t, { openPath:path=>{ opened.push(path); return ''; },
    pickSavePath:async()=>{ picks++; return join(f.root,'copy.txt'); } });
  const store = f.runtime.workspaceStore;
  store.configureNodeIdentity({nodeId:'a'.repeat(64)},owner);
  const link = store.createInvite({kind:'project_group',projectId:'a',accessLevel:'read_only'},owner);
  const {roomId} = await store.joinByCode({inviteCode:link.inviteCode},owner);
  const target = {roomId,kind:'project-file',relPath:'brief.txt'};
  writeFileSync(join(store.getProject(roomId).localDir,target.relPath),'内容');
  const db=new DatabaseSync(join(f.root,'data','delivery.sqlite')),data=Buffer.from('内容');
  const documentId=sha256(JSON.stringify([roomId,target.kind,target.relPath,sha256(store.getProject(roomId).localDir)]));
  db.prepare('INSERT INTO delivery_versions VALUES(?,?,?,?,?)').run('legacy',documentId,sha256(data),data,
    JSON.stringify({id:'legacy',number:1,name:target.relPath,relPath:target.relPath,sha256:sha256(data),units:[]}));
  db.close();
  const view = await f.call('delivery:resolve',target);
  const save = () => f.call('delivery:save',{...target,versionId:view.versionId});
  const open = () => f.call('deliverables:openWith',{...target,versionId:view.versionId});
  await store.updateProject('a',{allowExternalDownload:false},owner);
  await assert.rejects(f.call('delivery:resolve',target),{code:'auth/file-access-denied'});
  await assert.rejects(open(),{code:'auth/file-access-denied'});
  await assert.rejects(save(),{code:'auth/file-access-denied'});
  assert.equal(picks,0);
  await store.updateProject('a',{allowExternalDownload:true},owner);
  assert.equal((await save()).cancelled,false);
  assert.equal(readFileSync(join(f.root,'copy.txt'),'utf8'),'内容');
  await open();
  assert.equal(readFileSync(opened[0],'utf8'),'内容');
  assert.notEqual(opened[0],join(store.getProject(roomId).localDir,target.relPath));
  await store.updateProject('a',{allowExternalDownload:false},owner);
  await assert.rejects(open(),{code:'auth/file-access-denied'});
  assert.equal(opened.length,1);
});

test('U-104 Word lists contextual hits, scopes runs and cells, and edits individual paragraphs', async t => {
  const f = fixture(t), sourcePath = 'deliverables/合同.docx';
  const doc = await f.office(sourcePath, { format:'docx', paragraphs:['付款期 30 天', '验收期 30 天'] });
  const pkg = Package.open(Buffer.from(doc.data));
  const cell = '<w:tc><w:p><w:r><w:t>30 天</w:t></w:r></w:p></w:tc>';
  pkg.put('word/document.xml', pkg.get('word/document.xml').toString()
    .replace('付款期 30 天','付款期 3</w:t></w:r><w:r><w:t>0 天')
    .replace('</w:body>','<w:tbl><w:tr>' + cell + cell + '</w:tr></w:tbl></w:body>'));
  await f.create({ ...doc, data:pkg.save(), uploadId:'word-precise' });
  const edit = async fields => (await f.worker.parse({kind:'parse-docx',data:(await f.office('修订.docx',
    {format:'docx',sourcePath,...fields})).data})).blocks;
  const pair = {find:'30 天',text:'45 天'};
  await assert.rejects(edit({replacements:[pair]}), error => {
    assert.equal(error.code,'doc/ambiguous-edit');
    assert.deepEqual(error.candidates.map(hit => hit.context), ['付款期 30 天','验收期 30 天','30 天','30 天']);
    assert.equal(error.candidates[1].paragraphId,'p2');
    assert.equal(error.candidates[3].column,2);
    return true;
  });
  for (const locator of [{paragraphIndex:1},{paragraphId:'p1'},{occurrence:1}]) {
    const blocks = await edit({replacements:[{...pair,...locator},{...pair,tableIndex:1,row:1,column:2}]});
    assert.deepEqual(blocks.slice(0,2).map(row=>row.text), ['付款期 45 天','验收期 30 天']);
    assert.deepEqual(blocks[2].rows[0].map(item=>item.text), ['30 天','45 天']);
  }
  const all = await edit({ replacements:[{...pair, replaceAll:true}] });
  assert.deepEqual(all.slice(0,2).map(row=>row.text), ['付款期 45 天','验收期 45 天']);
  const revised = await edit({paragraphEdits:[{action:'insert',paragraphIndex:1,side:'after',text:'新增条款'},{action:'delete',paragraphId:'p3'}]});
  assert.deepEqual(revised.slice(0,2).map(row=>row.text), ['付款期 30 天','新增条款']);
});

test('U-104 PPT uses display order and text shape IDs, preserves other hits, inserts and deletes real slides', async t => {
  const f = fixture(t), sourcePath = 'deliverables/合同.pptx';
  const deck = await f.office(sourcePath,{format:'pptx',slides:[{title:'付款期 30 天',bullets:['验收期 30 天']},{title:'尾页',bullets:[]}]});
  await f.create({...deck,uploadId:'ppt-precise'});
  const edit = async slideEdits => {
    const {data} = await f.office('修订.pptx',{format:'pptx',sourcePath,slideEdits});
    assert.deepEqual(checkPackage(Package.open(Buffer.from(data))),[]);
    return (await f.worker.parse({kind:'parse-pptx',data})).slides.map(row=>row.texts.join('|'));
  };
  const pair = {find:'30',text:'45'};
  await assert.rejects(edit([{slideNumber:1,replacements:[pair]}]), error => {
    assert.equal(error.code,'doc/ambiguous-edit');
    assert.deepEqual(error.candidates.map(hit=>[hit.slideNumber,hit.shapeIndex,hit.shapeId]), [[1,1,'2'],[1,2,'3']]);
    return true;
  });
  for (const locator of [{shapeIndex:1},{shapeId:2},{occurrence:1}]) {
    assert.deepEqual(await edit([{slideNumber:1,replacements:[{...pair,...locator}]}]), ['付款期 45 天|• 验收期 30 天','尾页']);
  }
  assert.deepEqual(await edit([{slide:1,replacements:[{...pair,replaceAll:true}]},
    {slideNumber:2,action:'insert',title:'增补页',bullets:['说明']},{slideNumber:3,action:'delete'}]),
    ['付款期 45 天|• 验收期 45 天','增补页|• 说明']);
});

test('U-103 scans the second sheet beyond 800 cells and caches dependent formulas before preview', async t => {
  const f=fixture(t), sourcePath='deliverables/薪酬.xlsx';
  const rows=Array.from({length:80},()=>Array(10).fill(0));
  rows[0]=[100,200,{formula:'A1+B1'},...Array(7).fill(0)];
  const book=await f.office(sourcePath,{format:'xlsx',sheets:[{name:'明细',rows},{name:'奖金',rows:[['小李',3000]]}]});
  await f.create({...book,uploadId:'salary'});
  const target={roomId:'a',kind:'project-file',relPath:sourcePath};
  const newBook=await f.office('二稿.xlsx',{format:'xlsx',sourcePath,cells:[{sheet:'明细',cell:'A1',value:150},{sheet:'奖金',cell:'B1',value:5000}]});
  const receipt=await f.create({...newBook,uploadId:'salary-new'});
  const revised={...target,relPath:receipt.relPath};
  assert.equal((await f.call('delivery:resolve',revised)).sha256,receipt.sha256);
  assert.match(Package.open(Buffer.from(newBook.data)).get('xl/worksheets/sheet2.xml').toString(),/>5000</);
  assert.match(Package.open(Buffer.from(newBook.data)).get('xl/worksheets/sheet1.xml').toString(),/<f>A1\+B1<\/f><v>350<\/v>/);
});

test('U-103 recomputes pure formulas, skips inactive IF branches and explicitly flags unsupported or circular references',async t=>{
  const f=fixture(t);
  const formulas=['SUM($A$1:B1)','AVERAGE(A1:B1)','MIN(A1:B1)','MAX(A1:B1)','COUNT(A1:B1)',
    'IF(A1<B1,"正常",1/0)','(B1-A1)*3/2','IF(A1=2,TRUE,FALSE)','VLOOKUP(A1,A1:B1,2)','L1','M1+N1'];
  const book=await f.office('计算.xlsx',{format:'xlsx',sheets:[{name:'表',rows:[[2,4,...formulas.map(formula=>({formula,result:999}))]]}]});
  const cells=xlsxRead(Package.open(Buffer.from(book.data)),'表').rows[0].cells;
  assert.deepEqual(Object.values(cells).slice(2).map(item=>item.f),formulas);
  assert.deepEqual(Object.values(cells).slice(2).map(item=>item.v),[6,3,2,4,2,'正常',3,true,'待重算','待重算','待重算']);
});

test('U-103 uncached imported formulas, sparse wide cells and deletions use the immutable source bytes',async t=>{
  const f=fixture(t), target={roomId:'a',kind:'project-file',relPath:'原始报表.xlsx'};
  const path=join(f.root,'a',target.relPath);
  const book=new ExcelJS.Workbook(), sheet=book.addWorksheet('表一');
  sheet.addRow([100,200,{formula:'A1+B1'},{formula:'VLOOKUP(A1,A1:B1,2)'}]);
  sheet.getCell('AA235').value='旧值';
  book.addWorksheet('表二').getCell('A1').value='待删除';
  const original=Buffer.from(await book.xlsx.writeBuffer());
  await f.runtime.fileGateway.importProjectFile({actor:owner,projectId:'a',relPath:target.relPath,data:original});
  assert.deepEqual(readFileSync(path),original);
  sheet.getCell('AA235').value=null;
  book.removeWorksheet(book.getWorksheet('表二').id);
  writeFileSync(path,await book.xlsx.writeBuffer());
  assert.equal((await f.call('delivery:resolve',target)).sha256,sha256(original));
});

test('U-142 opens supported text, HTML and code, handles scripts as text and keeps Save As independent',async t=>{
  const opened=[],f=fixture(t,{openPath:path=>{opened.push(path);return '';},
    pickSavePath:({defaultName})=>join(f.root,defaultName)});
  for (const name of ['网页.html','数据.yaml','配置.toml','样式.css','应用.ts','命令.cmd']) {
    const data=Buffer.from('原始字节');
    const {relPath}=await f.create({relPath:name,data,uploadId:'text-'+opened.length});
    const target={roomId:'a',kind:'project-file',relPath};
    await f.call('deliverables:openWith',target);
    if (name.endsWith('.cmd')) assert.match(opened.at(-1),/\.cmd\.txt$/);
    else assert.equal(opened.at(-1),join(f.root,'a',relPath));
    assert.deepEqual(readFileSync(opened.at(-1)),data);
    writeFileSync(join(f.root,'a',relPath),'外部新稿');
    await f.call('deliverables:openWith',target);
    const copy=opened.at(-1);
    assert.notEqual(copy,join(f.root,'a',relPath));
    assert.deepEqual(readFileSync(copy),data);
    writeFileSync(copy,'原生应用修改');
    await f.call('delivery:save',target);
    assert.deepEqual(readFileSync(join(f.root,name)),data);
    assert.equal(readFileSync(copy,'utf8'),'原生应用修改');
    assert.equal(readFileSync(join(f.root,'a',relPath),'utf8'),'外部新稿');
  }
  await assert.rejects(f.call('deliverables:openWith',{roomId:'a',kind:'project-file',relPath:'未知.exe'}),{code:'delivery/not-found'});
});

test('U-142 a same-path edit cannot substitute a later version for a quoted receipt',async t=>{
  const opened=[], f=fixture(t,{openPath:path=>{opened.push(path);return '';}});
  const projectId='a',relPath='mod.md',base={projectId,relPath,actor:owner};
  const original=await f.runtime.fileGateway.writeProjectFile({...base,text:'旧稿'});
  const edited=await f.runtime.fileGateway.editProjectFile({...base,expectedSha256:original.sha256,oldText:'旧稿',newText:'新稿'});
  const refs=[original,edited].map((details,i)=>{
    const messageId='msg-'+i;
    f.runtime.workspaceStore.appendMessage({messageId,roomId:'a',role:'assistant',text:'交付：`mod.md`',
      audience:['local-owner:owner'],visibilityScope:'file_read_required',fileIds:['a'],
      process:[{toolName:i?'edit_project_file':'write_project_file',result:{details}}]},writer);
    return {roomId:'a',kind:'project-file',relPath,messageId};
  });
  writeFileSync(join(f.root,'a',relPath),'同名替换');
  for(const target of refs) await f.call('deliverables:openWith',target);
  assert.deepEqual(opened.map(path=>readFileSync(path,'utf8')),['旧稿','新稿']);
  const latest=await f.call('delivery:resolve',refs[1]);
  await assert.rejects(f.call('delivery:resolve',{...refs[0],versionId:latest.versionId}),{code:'delivery/not-found'});
});

test('U-142 · an unverified historical message cannot acquire a newer same-name snapshot solely by path',async t=>{
  const opened=[],f=fixture(t,{openPath:path=>{opened.push(path);return '';}});
  const relPath='deliverables/旧记录.md',messageId='historic',roomId='a';
  f.append(roomId,messageId,'原件 `'+relPath+'`');
  await new Promise(resolve=>setTimeout(resolve,5));
  await f.runtime.fileGateway.writeProjectFile({projectId:roomId,relPath,text:'后来的同名文件',actor:owner});
  const current=await f.call('delivery:resolve',{roomId,kind:'project-file',relPath});
  const old={roomId,messageId,kind:'project-file',relPath};
  for(const target of [old,{...old,versionId:current.versionId}]) {
    await assert.rejects(f.call('deliverables:openWith',target),{code:'delivery/unverified-original'});
  }
  assert.deepEqual(opened,[]);
});

test('U-142 · a later edit leaves the sole earlier snapshot available to the original message',async t=>{
  const opened=[], f=fixture(t,{openPath:path=>{opened.push(path);return '';}});
  const relPath='deliverables/旧稿.md',options={projectId:'a',actor:owner,relPath};
  const first=await f.runtime.fileGateway.writeProjectFile({...options,text:'第一版'});
  f.append('a','original','请检查 `'+relPath+'`');
  await new Promise(resolve=>setTimeout(resolve,5));
  await f.runtime.fileGateway.writeProjectFile({...options,text:'第二版',expectedSha256:first.sha256});
  const target={roomId:'a',messageId:'original',kind:'project-file',relPath};
  const version=await f.call('delivery:resolve',target);
  assert.equal(version.sha256,first.sha256);
  await f.call('deliverables:openWith',{...target,versionId:version.versionId});
  assert.equal(readFileSync(opened[0],'utf8'),'第一版');
});
