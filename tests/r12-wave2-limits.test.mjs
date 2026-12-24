import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyCompanyState } from '../packages/company-core/store.js';
import { projectHandlers } from '../packages/company-core/projects.js';
import { BUILTIN_TEMPLATES } from '../packages/company-core/builtin-templates.js';
import { projectDeliveryPaths } from '../packages/shared/delivery-reference.js';
import { ChatAttachments } from '../packages/runtime/chat-attachments.mjs';
import { REVIEW_TIMEOUT_MS, reviewDecision, sensitiveReviewInput } from '../packages/runtime/operation-review.mjs';
import { recallLimit, pickRecall } from '../packages/memory/recall-pure.js';
import { localSegments } from '../packages/memory/embedding-local.js';
import { DocWorkerHost } from '../electron/doc-worker-host.mjs';
import { prepareOfficeDeliverable, validateOfficeRequest } from '../packages/runtime/delivery-office.mjs';
import { safeFormula } from '../packages/office/xlsx-policy.js';

test('company templates allow contextual answers and all employee roles can serve five live projects', async () => {
  assert.doesNotMatch(JSON.stringify(BUILTIN_TEMPLATES), /(?:100|300)\s*字/);
  const state = emptyCompanyState(), handlers = projectHandlers();
  state.actors.user = {id:'user',kind:'owner',status:'active'};
  state.companies.c = {id:'c', status:'active'};
  state.departments.d = {id:'d', company_id:'c', status:'active'};
  for (const id of ['lead','worker','keeper']) state.employees[id] = {id, name:id, department_id:'d', status:'active', bot_id:id};
  const ids = [];
  for (let i = 0; i < 5; i++) {
    const {aggregate_id:pid} = await handlers['project.create']({state, now:Date.now, payload:{
      name:'多项目 ' + i, brief:'检验成员隔离', coordinator_employee_id:'lead', memory_employee_id:'keeper', create_group:false,
    }});
    await handlers['project.member.add']({state, now:Date.now, payload:{project_id:pid, employee_id:'worker',role:'executor'}});
    await handlers['project.member.add']({state, now:Date.now, payload:{project_id:pid, employee_id:'keeper',role:'memory_keeper'}});
    state.projects[pid].status = 'active';
    ids.push(pid);
    assert.equal(Object.values(state.members).filter(m => m.project_id === pid && m.role === 'coordinator').length, 1);
  }
  for (const employee of Object.values(state.employees)) assert.deepEqual(employee.project_ids, ids);
});

test('file references stop at 200 unique safe paths and common code formats reach review', () => {
  const paths = Array.from({length:201}, (_,i) => 'src/unit' + i + '.tsx');
  const result = projectDeliveryPaths(['.env.json','.ssh/id.py','../bad.sql',paths[0],...paths].join(' '));
  assert.deepEqual(result, paths.slice(0,200));
  for (const ext of ['tsx','jsonl','yaml','sql','vue','py','go','toml','md','pptx'])
    assert.ok(!sensitiveReviewInput('处理项目文件',{path:'src/app.' + ext}), ext);
  for (const file of ['.env.json','dir/.ssh/code.py','credentials.json','src/.hidden/notes.md'])
    assert.ok(sensitiveReviewInput('处理项目文件',{path:file}), file);
});

test('review accepts 0.8 and escalates transport failure, timeout or refusal without retry', async () => {
  assert.equal(REVIEW_TIMEOUT_MS,60_000);
  const ok = {reviewerId:'second',confidence:.8,matchesTask:true,risk:'low',allow:true};
  const input = {employeeId:'writer'};
  let calls = 0;
  assert.equal(await reviewDecision(async () => { if (++calls === 1) throw Error(); return ok; }, input),'provider_error');
  assert.equal(calls,1);
  assert.equal(await reviewDecision(() => ok, input),'allowed');
  for (const [patch,reason,count] of [[{confidence:.799},'low_confidence',1],[{allow:false},'denied',1],
    [{reviewerId:'writer'},'same_model',1],[{risk:'high'},'denied',1],[{reasonCode:'timeout'},'timeout',1]]) {
    calls = 0;
    assert.equal(await reviewDecision(() => { calls++; return {...ok,...patch}; }, input),reason);
    assert.equal(calls,count);
  }
  const abort = new AbortController();
  calls = 0;
  assert.equal(await reviewDecision(() => { calls++; abort.abort(); }, {...input,signal:abort.signal}),'skipped');
  assert.equal(calls,1);
});

test('window-aware recall excludes private rows, extended MiniLM segments retain middle and tail', () => {
  const rows = Array.from({length:18}, (_,i)=>({id:String(i), text:'预算 计划 项目 '+i,visibilityScope:i < 3 ? 'owner_only' : 'room_public'}));
  for (const [context,k] of [[32768,8],[128000,10],[256000,12]]) {
    assert.equal(recallLimit(context),k);
    const hits = pickRecall({query:'预算 计划 项目',rows,limit:recallLimit(context),literal:true});
    assert.equal(hits.length,k);
    assert.ok(hits.every(hit=>Number(hit.id)>=3));
  }
  const segments = localSegments('甲'.repeat(2400)+'独特中段'+'乙'.repeat(2400)+'结尾');
  assert.ok(segments.length > 8 && segments.length <= 64);
  assert.match(segments.join(''),/独特中段/);
  assert.ok(segments.at(-1).endsWith('结尾'));
  assert.equal(localSegments('甲'.repeat(50000)).length,64);
});

test('attachment preparation and original-image input enforce 30 files and the aggregate image memory budget', async () => {
  const owner = {kind:'local-owner',callerId:'owner'};
  const mock = {get:(_room,id)=>({id}),readBytes:()=>({data:Buffer.from('89504e470d0a1a0a','hex')})};
  const prepare = count => ChatAttachments.prototype.prepare.call(mock,'room',Array.from({length:count},(_,i)=>({id:'x'+i})),owner);
  assert.equal((await prepare(30)).length,30);
  await assert.rejects(prepare(31),{code:'attachment/invalid-list'});
  const images = Array.from({length:8},(_,i)=>({id:'f'+i,kind:'image',mime:'image/png',size:3*1024**2}));
  const original = input => ChatAttachments.prototype.imageInputs.call(mock,'room',input,owner);
  assert.equal(original(images).length,8);
  assert.equal(original([...images,{...images[0],size:1}]).length,9);
  images[0].size=29*1024**2+1;
  assert.throws(()=>original(images),{code:'attachment/vision-limit'});
});

test('501 noted slides survive worker creation and parsing, long bullets and notes retain their boundaries', async t => {
  const docWorkerHost = new DocWorkerHost();
  t.after(()=>docWorkerHost.close());
  const slides = Array.from({length:501},(_,i)=>({title:'page '+(i+1),bullets:['item'],note:'note '+i}));
  const office = {format:'pptx',slides};
  const {data} = await prepareOfficeDeliverable({relPath:'deck.pptx',office,options:{},docWorkerHost});
  const parsed = await docWorkerHost.parse({kind:'parse-pptx',data});
  assert.equal(parsed.slides.length,501);
  assert.match(JSON.stringify(parsed.slides.at(-1)),/page 501/);
  slides[0] = {title:'大纲',bullets:Array(13).fill('文'.repeat(32000)),note:'注'.repeat(32000)};
  validateOfficeRequest(office);
  validateOfficeRequest({...office,slides:[...slides,slides[0]]});
  slides[0].note += '。';
  assert.throws(()=>validateOfficeRequest(office));
});

test('Excel accepts more sheets, rows, columns, 100k updates and modern functions within the grid', () => {
  const sheets = Array.from({length:21},(_,i)=>({name:'表'+i,rows:[[1]]}));
  sheets[0].rows = Array(10001).fill(Array(11).fill(1));
  sheets[1].rows = [Array(16384).fill(1)];
  validateOfficeRequest({format:'xlsx',sheets});
  const cells = Array.from({length:100000},(_,i)=>({sheet:'表1',cell:'A'+(i+1),value:i}));
  cells[0] = {sheet:'表1',cell:'XFD1048576',formula:'XLOOKUP(B2,A2:A4,C2:C4)'};
  const request = {format:'xlsx',sourcePath:'a.xlsx',cells};
  validateOfficeRequest(request);
  cells.push(cells[0]);
  validateOfficeRequest(request);
  assert.equal(safeFormula('LET(rate,0.1,ROUNDUP(XFD1048576*rate,2))'),true);
  for (const value of ['SUM(XFE1)','SUM(A1048577)','SUM(A0)','SUM(A:XFE)','SUM(1:1048577)','WEBSERVICE(A1)','[Book.xlsx]Sheet!A1','x'.repeat(8193)])
    assert.equal(safeFormula(value),false,value.slice(0,40));
});

test('Office worker keeps paragraph 1001 and applies the update after cell batch 100000 in order',async t=>{
  const docWorkerHost = new DocWorkerHost();
  t.after(()=>docWorkerHost.close());
  const build=(relPath,office,source)=>prepareOfficeDeliverable({relPath,office,docWorkerHost,options:{},
    fileGateway:{readProjectBytes:async()=>({data:source})}});
  const paragraphs=[...Array(1000).fill('正文'),'甲'.repeat(12001)+'尾段'];
  const word=await build('new.docx',{format:'docx',paragraphs});
  assert.match(JSON.stringify(await docWorkerHost.parse({kind:'parse-docx',data:word.data})),/尾段/);
  const base=await build('source.xlsx',{format:'xlsx',sheets:[{name:'表',rows:[[0]]}]});
  const cells=Array(100000).fill({sheet:'表',cell:'A1',value:1});
  cells.push({sheet:'表',cell:'A1',value:'批次尾部'});
  const changed=await build('result.xlsx',{format:'xlsx',sourcePath:'source.xlsx',cells},base.data);
  assert.match(JSON.stringify(await docWorkerHost.parse({kind:'parse-xlsx',data:changed.data})),/批次尾部/);
});
