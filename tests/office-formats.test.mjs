import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ExcelJS from 'exceljs'
import { DocWorkerHost } from '../electron/doc-worker-host.mjs'
import { Package } from '../packages/office/package.js'
import { writeZip } from '../packages/office/zip.js'
import { xlsxRead } from '../packages/office/xlsx.js'
import { docxCreate } from '../packages/office/docx-create.js'
import { createCrewLinkRuntime } from '../packages/runtime/index.mjs'
import { readSubmittedDocument, submittedDocuments } from '../packages/runtime/capability-local.mjs'

function worker(t) {
  const host = new DocWorkerHost()
  t.after(() => host.close())
  return (extension,data,options) => host.parse({ kind:'parse-office-auto', extension, data, options })
}

async function workbook() {
  const book = new ExcelJS.Workbook()
  const plain = book.addWorksheet('未标记')
  plain.addRow(['普通',0,false])
  const sheet = book.addWorksheet('预算')
  sheet.addRow(['重点',123,'蓝色','绿色','仅加粗','小计'])
  sheet.mergeCells('F1:G1')
  sheet.getCell('A1').font = { bold:true, strike:true, color:{ argb:'FFFF0000' } }
  sheet.getCell('A1').fill = { type:'pattern',pattern:'solid',fgColor:{ argb:'FFFFFF00' } }
  sheet.getCell('A1').note = { texts:[{text:'复核'},{text:'金额'}] }
  sheet.getCell('B1').font = { color:{ theme:1 } }
  sheet.getCell('C1').font = { color:{ theme:4, tint:0.4 } }
  sheet.getCell('D1').fill = { type:'pattern',pattern:'solid',fgColor:{ indexed:17 } }
  sheet.getCell('E1').font = { bold:true }
  const pkg = Package.open(Buffer.from(await book.xlsx.writeBuffer()))
  // A valid comment with no physical row/cell, linked from the second sheet only.
  const name = [...pkg.parts].find(p => /^xl\/comments\d+\.xml$/.test(p))
  pkg.put(name,pkg.get(name).toString().replace('</commentList>',
    '<comment ref="Z9" authorId="0"><text><t>仅有批注</t></text></comment></commentList>'))
  return pkg.save()
}

function word() {
  const pkg = Package.open(docxCreate({ paragraphs:['普通正文','重点'] }))
  pkg.put('word/document.xml',pkg.get('word/document.xml').toString()
    .replace('<w:r><w:t xml:space="preserve">重点</w:t></w:r>',`<w:commentRangeStart w:id="7"/>
      <w:r><w:rPr><w:color w:val="FF0000"/><w:highlight w:val="yellow"/></w:rPr><w:t>重点</w:t></w:r>
      <w:commentRangeEnd w:id="7"/><w:r><w:commentReference w:id="7"/></w:r>
      <w:r><w:rPr><w:color w:val="auto"/><w:highlight w:val="none"/></w:rPr><w:t>原文</w:t></w:r>`)
    .replace('</w:body>',`<w:tbl><w:tr><w:tc><w:p><w:r><w:rPr><w:shd w:fill="00FF00"/></w:rPr>
      <w:t>表内文字</w:t></w:r><w:r><w:commentReference w:id="9"/></w:r></w:p></w:tc></w:tr></w:tbl></w:body>`))
  pkg.put('word/comments.xml',`<w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
    <w:comment w:id="7" w:author="甲"><w:p><w:r><w:t>重算</w:t></w:r></w:p></w:comment>
    <w:comment w:id="9" w:author="乙"><w:p><w:r><w:t>已核对</w:t></w:r></w:p></w:comment></w:comments>`)
  pkg.relsOf('word/document.xml').set('rId7',{id:'rId7',type:'http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments',target:'comments.xml'})
  pkg.override('word/comments.xml','application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml')
  return pkg.save()
}

test('Excel styles resolve RGB, theme and indexed colors, notes, merges and sparse addresses without changing raw values',async t => {
  const data = await workbook(), read = worker(t)
  const {sheets:[plain,marked]} = await read('.XLSX',data)
  assert.deepEqual(plain.rows,[{row:1,cells:{ A1:{v:'普通'}, B1:{v:0}, C1:{v:false} }}])
  const cells = marked.rows[0].cells
  assert.deepEqual(cells.A1,{v:'重点',mark:'[黄底][红字][加粗][删除线][批注:复核金额]'})
  assert.deepEqual(cells.B1,{v:123})
  assert.equal(cells.C1.mark,'[蓝字]')
  assert.equal(cells.D1.mark,'[绿底]')
  assert.deepEqual(cells.E1,{v:'仅加粗'})
  assert.deepEqual(marked.merges,['F1:G1'])
  assert.deepEqual(marked.rows[1],{row:9,cells:{Z9:{mark:'[批注:仅有批注]'}}})
  const raw = xlsxRead(Package.open(data),'预算')
  assert.deepEqual(raw.rows[0].cells.A1,{v:'重点'})
  assert.equal(raw.marks.A1,cells.A1.mark)
  let body = '', page
  do {
    page = await read('.xlsx',data,{offset:body.length,limit:201})
    body += page.text
  } while (page.truncated)
  assert.deepEqual(JSON.parse(body).sheets,[plain,marked])
  const stamped = await read('.et',data)
  assert.match(stamped.text,/合并 F1:G1/)
  assert.match(stamped.text,/A1:重点\[黄底\]\[红字\]/)
})

test('Word run colors, highlight, shading, referenced and ranged notes render once, including tables',async t => {
  const data = word(), read = worker(t)
  const result = await read('.docx',data)
  assert.equal(result.blocks[0].text,'普通正文')
  assert.equal(result.blocks[1].text,'[红字][黄高亮]重点[批注:重算]原文')
  assert.equal(result.blocks[2].rows[0][0].text,'[绿底]表内文字[批注:已核对]')
  assert.deepEqual(result.comments.map(note => note.anchorsTo),['p2','t1'])
  assert.equal((await read('.wps',data)).text,result.blocks[0].text+'\n'+result.blocks[1].text+'\n'+result.blocks[2].rows[0][0].text)
})

// CFB v3 fixture. Sector 0 is FAT, sector 1 directory, then 4096-byte regular streams.
function compound(streams) {
  const names = Object.keys(streams)
  const file = Buffer.alloc((3 + names.length * 8) * 512)
  Buffer.from('d0cf11e0a1b11ae1','hex').copy(file)
  for (const [off,n] of [[24,0x3e],[26,3],[28,0xfffe],[30,9],[32,6]]) file.writeUInt16LE(n,off)
  const end = 0xfffffffe, free = 0xffffffff
  for (const [off,n] of [[44,1],[48,1],[56,4096],[60,end],[68,end]]) file.writeUInt32LE(n,off)
  file.fill(255,80,1024)
  file.writeUInt32LE(0xfffffffd,512)
  file.writeUInt32LE(end,516)
  const directory = (i,name,type,child,right,start,size) => {
    const p = 1024 + i * 128
    file.write(name,p,'utf16le')
    file.writeUInt16LE(2 * (name.length + 1),p + 64)
    file[p + 66] = type
    file[p + 67] = i <= 1 ? 1 : 0
    for (const [offset,n] of [[68,free],[72,right],[76,child],[116,start],[120,size]]) file.writeUInt32LE(n,p + offset)
  }
  directory(0,'Root Entry',5,1,free,end,0)
  for (const [i,name] of names.entries()) {
    const sector = 2 + i * 8
    directory(i + 1,name,2,free,i + 1 < names.length ? i + 2 : free,sector,4096)
    for (let j = sector; j < sector + 8; j++) file.writeUInt32LE(j === sector + 7 ? end : j + 1,512 + j * 4)
    streams[name].copy(file,(sector + 1) * 512)
  }
  return file
}

function biff() {
  const record = (id,body = Buffer.alloc(0)) => {
    const h = Buffer.alloc(4)
    h.writeUInt16LE(id); h.writeUInt16LE(body.length,2)
    return Buffer.concat([h,body])
  }
  const bof = type => record(0x809,Buffer.from([0,6,type,0,0xbb,0x0d,0xcc,7,0x41,0,0,0,6,0,0,0]))
  const table = Buffer.concat([Buffer.from([0,0,0,0,0,0,2,1]),Buffer.from('考勤','utf16le')])
  const font = Buffer.from('dc0000000a00bc020000000000000500417269616c','hex')
  const xf = Buffer.alloc(20); xf[17] = 4; xf[18] = 13
  const globals = Buffer.concat([bof(5),record(0x42,Buffer.from([0xb0,4])),record(0x31,font),record(0xe0,xf)])
  const rest = Buffer.concat([
    record(0xfc,Buffer.concat([Buffer.from([1,0,0,0,1,0,0,0,3,0,1]),Buffer.from('张','utf16le')])),
    record(0x3c,Buffer.concat([Buffer.from([1]),Buffer.from('三甲','utf16le')])),record(10),
  ])
  table.writeUInt32LE(globals.length + 4 + table.length + rest.length)
  const number = Buffer.alloc(14)
  number.writeUInt16LE(1,2); number.writeDoubleLE(-125.75,6)
  return compound({Workbook:Buffer.concat([globals,record(0x85,table),rest,bof(16),
    record(0xfd,Buffer.alloc(10)),record(0x203,number),record(0x27e,Buffer.from([1,0,0,0,0,0,0x93,1,0,0])),record(10)])})
}

function legacyDoc() {
  const doc = Buffer.alloc(4096), table = Buffer.alloc(4096)
  const text = '合同原文\r'
  doc.writeUInt16LE(0xa5ec); doc.writeUInt16LE(0xc1,2); doc.writeUInt16LE(0x204,10)
  doc.writeUInt32LE(text.length,76); doc.writeUInt32LE(21,422)
  table[0] = 2; table.writeUInt32LE(16,1); table.writeUInt32LE(text.length,9); table.writeUInt32LE(1024,15)
  doc.write(text,1024,'utf16le')
  return compound({ '1Table':table, WordDocument:doc })
}

function legacyPpt() {
  const atom = (ver,type,body) => {
    const h = Buffer.alloc(8)
    h[0] = ver; h.writeUInt16LE(type,2); h.writeUInt32LE(body.length,4)
    return Buffer.concat([h,body])
  }
  return compound({ 'PowerPoint Document':Buffer.concat([
    atom(15,1008,atom(0,4000,Buffer.from('*','utf16le'))),
    atom(15,1006,Buffer.concat([atom(0,4000,Buffer.from('季度计划','utf16le')),atom(0,4008,Buffer.from('Q4'))])),
  ]) })
}

const html = Buffer.from('<html><head><style>hidden</style></head><body><table><tr><td>工资</td><td>7&amp;8</td></tr><tr><td>补贴</td><td>150</td></tr></table></body></html>')
const xml = Buffer.from('<?xml version="1.0"?><Workbook xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"><Worksheet ss:Name="考评"><Table><Row><Cell><Data ss:Type="String">得分</Data></Cell><Cell><Data ss:Type="Number">98</Data></Cell></Row></Table></Worksheet></Workbook>')

test('OLE2 BIFF8 SST continuation, XF, NUMBER and RK, OLE Word pieces and PowerPoint atoms work with WPS aliases',async t => {
  const read = worker(t)
  for (const ext of ['.xls','.et']) {
    const {text} = await read(ext,biff())
    assert.match(text,/工作表 考勤\nA1:张三甲\[黄底\]\[红字\]\[加粗\]/)
    assert.match(text,/B1:-125\.75/)
    assert.match(text,/A2:1\[黄底\]/)
  }
  for (const ext of ['.doc','.wps']) assert.equal((await read(ext,legacyDoc())).text,'合同原文')
  assert.equal((await read('.ppt',legacyPpt())).text,'季度计划\nQ4')
  const broken = biff()
  broken.writeUInt32LE(2,520)
  await assert.rejects(read('.xls',broken),{ code:'doc/invalid-document' })
})

test('HTML and SpreadsheetML exports keep rows, Chinese and entities, including GBK HTML',async t => {
  const read = worker(t)
  for (const ext of ['.xls','.et','.wps']) {
    assert.equal((await read(ext,html)).text,'工资\t7&8\n补贴\t150')
    assert.equal((await read(ext,xml)).text,'工作表 考评\n得分\t98')
  }
  const gbk = Buffer.concat([Buffer.from('<table><tr><td>'),Buffer.from('d6d0cec4','hex'),Buffer.from('</td></tr></table>')])
  assert.equal((await read('.xls',gbk)).text,'中文')
})

const rtf = Buffer.from(String.raw`{\rtf1\ansi\ansicpg936{\fonttbl{\f0 Arial;}}{\*\generator ignored;}\uc1\u20013?\u25991?\par \'d6\'d0\'ce\'c4\tab {\uc0\u-10179\u-8704}\{ok\}}`,'latin1')
test('RTF honors signed UTF-16, group-scoped uc, escaped punctuation, GBK and pagination',async t => {
  const read = worker(t)
  const text = '中文\n中文\t😀{ok}'
  assert.equal((await read('.rtf',rtf)).text,text)
  const first = await read('.rtf',rtf,{offset:0,limit:7})
  const last = await read('.rtf',rtf,{offset:first.nextOffset,limit:20})
  assert.equal(first.text + last.text,text)
  assert.equal(last.nextOffset,null)
})

const encoded = value => '=?UTF-8?B?' + Buffer.from(value).toString('base64') + '?='
const mail = Buffer.from([
  'From: ' + encoded('张三') + ' <sender@example.test>', 'To: =?gbk?Q?=D6=D0=CE=C4?= <team@example.test>',
  'Subject: ' + encoded('月度'), ' ' + encoded('账单'), 'Date: Wed, 16 Dec 2026 08:00:00 +0800',
  'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="outer"', '',
  '--outer','Content-Type: multipart/alternative; boundary=alt','',
  '--alt','Content-Type: text/plain; charset=gbk','Content-Transfer-Encoding: quoted-printable','','=D6=D0=','=CE=C4',
  '--alt','Content-Type: text/html; charset=utf-8','Content-Transfer-Encoding: base64','',
  Buffer.from('<p>重复内容</p>').toString('base64'),'--alt--',
  '--outer','Content-Type: application/pdf','Content-Disposition: attachment; filename="' + encoded('发票.pdf') + '"',
  'Content-Transfer-Encoding: base64','',Buffer.from('附件内容').toString('base64'),
  '--outer',"Content-Disposition: attachment; filename*=utf-8''%E6%B8%85%E5%8D%95.xls",'','binary','--outer--','',
].join('\r\n'))

test('EML decodes folded Chinese MIME headers, quoted-printable, base64, alternative bodies and attachment names',async t => {
  const read = worker(t)
  const {text} = await read('.eml',mail)
  for (const expected of ['发件人：张三','收件人：中文','主题：月度账单','日期：Wed, 16 Dec','发票.pdf、清单.xls','\n\n中文']) assert.ok(text.includes(expected),text)
  assert.doesNotMatch(text,/附件内容|重复内容|binary/)
  const body = Buffer.from('<p>邮件正文</p>').toString('base64')
  const single = Buffer.from('Content-Type: text/html; charset=UTF-8\nContent-Transfer-Encoding: base64\n\n' + body)
  assert.equal((await read('.eml',single)).text.trim(),'邮件正文')
})

const ofd = writeZip([
  {name:'OFD.xml',data:'<ofd:OFD xmlns:ofd="http://www.ofdspec.org/2016"><ofd:DocBody><ofd:DocInfo><ofd:Title>电子发票</ofd:Title></ofd:DocInfo></ofd:DocBody></ofd:OFD>'},
  ...[10,2].map(n => ({ name:'Doc_0/Pages/Page_' + n + '/Content.xml',data:'<Page><TextObject><TextCode X="0">税额 &amp; 金额 '+n+'</TextCode></TextObject></Page>' })),
])
const archive = () => writeZip([
  { name:'资料/',data:'' }, { name:'资料/说明.txt',data:'本月清单' }, { name:'资料/合同.docx',data:word() },
  { name:'资料/明细.xls',data:biff() }, { name:'资料/发票.ofd',data:ofd }, { name:'图片.png',data:'不应提取' },
  { name:'子包.zip',data:writeZip([{name:'递归.txt',data:'不应递归'}]) }, { name:'损坏.xlsx',data:'bad' },
])

test('OFD pages sort numerically, ZIP lists all members and isolates broken, binary and nested entries',async t => {
  const read = worker(t)
  const result = await read('.ofd',ofd)
  assert.match(result.text,/税额 & 金额 2\n税额 & 金额 10/)
  assert.match(result.text,/电子发票/)
  const {text} = await read('.zip',archive())
  for (const expected of ['资料/说明.txt','本月清单','[批注:重算]','张三甲','税额','图片.png','子包.zip','暂不可提取']) assert.ok(text.includes(expected),text)
  assert.doesNotMatch(text,/不应提取|不应递归/)
})

test('ZIP safety applies to aliases and nested Office, including duplicate names, headers, CRC and aggregate budgets',async t => {
  const read = worker(t)
  const bad = writeZip([{name:'../bad',data:'test'}])
  const duplicate = writeZip([{name:'a',data:'x'},{name:'a',data:'y'}])
  const mismatch = writeZip([{name:'a',data:'test'}])
  mismatch[30] = 98
  const corrupt = writeZip([{name:'a',data:'test'}])
  corrupt[corrupt.readUInt32LE(corrupt.length - 6)+16] ^= 1
  for (const data of [bad,duplicate,mismatch,corrupt]) await assert.rejects(read('.zip',data))
  const bomb = writeZip([{name:'bomb',data:Buffer.alloc(11 * 1024 * 1024)}])
  for (const ext of ['.zip','.wps','.et','.ofd']) await assert.rejects(read(ext,bomb),{code:'doc/zip-ratio-exceeded'})
  await assert.rejects(read('.zip',writeZip([{name:'nested.docx',data:bomb}])),{code:'doc/zip-ratio-exceeded'})
  const many = writeZip(Array.from({length:1000},(_,i) => ({name:i+'.txt',data:''})))
  await assert.rejects(read('.zip',writeZip([{name:'a.ofd',data:many},{name:'b.ofd',data:many}])),{code:'doc/zip-too-many-entries'})
  const full = writeZip([{name:'other.bin',data:Buffer.alloc(9 * 1024 * 1024)}])
  const nested = writeZip(Array.from({length:8},(_,i) => ({name:i+'.ofd',data:full})))
  await assert.rejects(read('.zip',nested),{code:'doc/zip-total-too-large'})
  assert.equal((await read('.rtf',rtf)).text.startsWith('中文'),true)
})

test('real chat, project and local paths share worker extraction, preserve originals and handle unreadable files', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(),'crewlink-office-read-')))
  const project = join(root,'project'), owner = {kind:'local-owner',callerId:'owner'}
  mkdirSync(project)
  const host = new DocWorkerHost()
  const runtime = createCrewLinkRuntime({dataDir:join(root,'data'),docWorkerHost:host})
  t.after(async () => { await runtime.close(); rmSync(root,{recursive:true,force:true}) })
  runtime.initialize(owner)
  runtime.workspaceStore.createProject({id:'p',localDir:project},owner)
  const files = [
    ['xlsx',await workbook(),'[批注:复核金额]'],['docx',word(),'[黄高亮]重点'],['xls',biff(),'张三甲'],
    ['wps',word(),'[批注:已核对]'],['et',html,'补贴'],['doc',legacyDoc(),'合同原文'],['ppt',legacyPpt(),'季度计划'],
    ['rtf',rtf,'中文'],['zip',archive(),'本月清单'],['eml',mail,'月度账单'],['ofd',ofd,'税额'],
  ]
  for (const [ext,data,expected] of files) {
    const relPath = '原件.' + ext, path = join(project,relPath)
    writeFileSync(path,data)
    assert.deepEqual(submittedDocuments('请读 “' + path + '”',{}),[path])
    const attachment = await runtime.attachments.stage('p',{path},owner)
    assert.equal(attachment.extractionStatus,'ready',ext)
    assert.ok(attachment.text.includes(expected),ext)
    assert.deepEqual(runtime.attachments.readBytes('p',attachment.id,owner).data,data)
    const page = await runtime.fileGateway.readProjectFile({projectId:'p',relPath,actor:owner})
    const local = await readSubmittedDocument(path,{docWorkerHost:host,authorize(){}})
    assert.equal(page.visibilityScope,'file_read_required')
    assert.equal(page.text,local.text)
    assert.ok(page.text.includes(expected),ext)
    assert.deepEqual(readFileSync(path),data)
  }
  const path = join(project,'残缺.xls'), data = Buffer.from('d0cf11e0a1b11ae1','hex')
  writeFileSync(path,data)
  const unreadable = await readSubmittedDocument(path,{docWorkerHost:host,authorize(){}})
  assert.equal(unreadable.extractionStatus,'unavailable')
  const saved = await runtime.attachments.stage('p',{path},owner)
  assert.equal(saved.extractionStatus,'unavailable')
  assert.deepEqual(runtime.attachments.readBytes('p',saved.id,owner).data,data)
  const page = await runtime.fileGateway.readProjectFile({projectId:'p',relPath:'残缺.xls',actor:owner})
  assert.equal(page.extractionStatus,'unavailable')
})

test('a repeated shared string larger than the RSS budget when expanded still supports first and last JSON pages',async t => {
  const read = worker(t), pkg = Package.open(await workbook())
  const shared = '中'.repeat(29998) + '😀'
  pkg.put('xl/sharedStrings.xml','<sst><si><t>' + shared + '</t></si></sst>')
  const rows = Array.from({length:14000},(_,i) => `<row r="${i+1}"><c t="s" r="A${i+1}"><v>0</v></c></row>`)
  pkg.put('xl/worksheets/sheet1.xml','<worksheet><sheetData>' + rows.join('') + '</sheetData></worksheet>')
  const data = pkg.save()
  const first = await read('.xlsx',data,{offset:0,limit:250})
  assert.ok(first.totalChars > 384 * 1024 * 1024)
  assert.equal(first.nextOffset,250)
  assert.match(first.text,/中{12}/)
  const tail = await read('.xlsx',data,{offset:first.totalChars-1000,limit:1000})
  assert.equal(tail.nextOffset,null)
  assert.match(tail.text,/批注:仅有批注/)
  assert.match(tail.text,/"date1904":false\}$/)
})
