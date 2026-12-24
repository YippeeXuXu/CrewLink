import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai';
import { DocWorkerHost } from '../electron/doc-worker-host.mjs';
import { createCrewLinkRuntime } from '../packages/runtime/index.mjs';
import { principalOf } from '../packages/runtime/shared.mjs';
import { writeZip } from '../packages/office/zip.js';
import { docxCreate } from '../packages/office/docx-create.js';

const owner = {kind:'local-owner',callerId:'owner'};
// Independent fixtures. RAR5 store entry also verified with bsdtar; 7z is LZMA.
const rar = Buffer.from('UmFyIRoHAQDFGjMyAwEAAHItfzYdAgIYBBggNE9EiAAAEOi1hOaWmS/moLjpqowubWTmnKzmnIjlh63mja7moLjpqozpgJrov4cZsjo1AwUAAA==','base64');
const seven = Buffer.from('N3q8ryccAAMxZHYFGQAAAAAAAABkAAAAAAAAAPah2M8AdCvTblTr696MUZ24fK61w3Ckx//9YFAAAQQGAAEJGQAHCwEAASMDAQEFXQAAgAAMDgAICgE4RzgNAAAFAREPAO1RwYsuAHQAeAB0AAAAFAoBAPD0OrL+kN0BEgoBAPD0OrL+kN0BEwoBANLxOrL+kN0BFQYBACCApIEAAA==','base64');
const encrypted = Buffer.from('N3q8ryccAASLeVRfgAAAAAAAAAAuAAAAAAAAAJnGJy3TeaGxok0qK/RifukTyLx9Jo+zhc05pPDxpLoUD/Q2FScFg3X3FiBo2xUA+184LDo3Wm77lhsYddaXOOTc/owVGLh3VVaphuc9fF9/P/cHV6QTbB2GXoZh/6ALmH4VwsVzjrfKn8T0hleOv0ZwfNEnNgnjAZ1ERDyMGcVW7YaS/BcGEAEJcAAHCwEAASQG8QcBElMPct4VPmUMLsW4Hqxh5igl3gxqCgEfS18gAAA=','base64');

function fixture(t) {
  const dataDir=realpathSync(mkdtempSync(join(process.env.CREWLINK_DATA_DIR ?? tmpdir(),'group-files-')));
  const steps=[],requests=[],paths=[];
  let runtime;
  const open=()=>{
    runtime=createCrewLinkRuntime({dataDir,docWorkerHost:new DocWorkerHost(),localSkillDirs:[],streamRetryBaseMs:0,
      streamFn(model,context) {
        requests.push(structuredClone(context));
        const last=context.messages.at(-1);
        if (last?.role==='toolResult' && !last.isError) {
          const result=JSON.parse(last.content[0].text);
          const path=result.readOnlyPath;
          if (path) paths.push({path,bytes:readFileSync(path),mode:statSync(path).mode});
        }
        const step=steps.shift(), stream=new AssistantMessageEventStream();
        const message={role:'assistant',api:model.api,provider:model.provider,model:model.id,timestamp:Date.now(),
          usage:{input:5,output:4,cacheRead:0,cacheWrite:0,totalTokens:9,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},
          stopReason:step?.name?'toolUse':'stop',
          content:step?.name?[{type:'toolCall',id:'call-'+requests.length,...step}]:[{type:'text',text:'已核对'}]};
        queueMicrotask(()=>stream.push({type:'done',reason:message.stopReason,message}));
        return stream;
      }});
    runtime.initialize(owner);
  };
  open();
  t.after(async()=>{await runtime.close();rmSync(dataDir,{recursive:true,force:true});});
  const store=runtime.workspaceStore;
  const account=store.saveProviderAccount({vendor:'magpie',manualModels:['writer']},owner);
  store.setDefaultModelConfig({providerAccountId:account.id,modelId:'writer',reasoningEffort:'off'},owner);
  const {id:projectId,localDir}=store.createProject({name:'附件测试',includeSteward:true},owner);
  const stage=(name,bytes)=>{
    const path=join(dataDir,name);
    writeFileSync(path,bytes);
    return runtime.attachments.stage(projectId,{path},owner);
  };
  return {stage,projectId,localDir,requests,paths,steps,get runtime(){return runtime;},
    async reopen(){await runtime.close();open()},
    async add(id) {
      const workspace=runtime.workspaceStore;
      workspace.createEmployee({id,name:id,sandbox:'read_only'},owner);
      await workspace.setMember(projectId,'local:'+id,'executor',owner);
    },
    run:(employeeId,attachments=[])=>runtime.engine.startRun({projectId,employeeId,text:'核对这次群聊的材料',attachments},owner).chainCompletion,
  };
}
const read = (attachmentId,archiveEntry,range={})=>({name:'read_chat_attachment',arguments:{
  ...(attachmentId && {attachmentId}),...(archiveEntry && {archiveEntry}),...range}});
const results = f => f.requests.map(req=>req.messages.at(-1)).filter(row=>row?.role==='toolResult')
  .map(row=>row.isError ? {error:row.content[0].text} : JSON.parse(row.content[0].text));

test('U-161 · 冷启动后正式受派员工从群附件清单读取 RAR 内原文、完整长稿和只读原件，未送达文件不可见',async t=>{
  const f=fixture(t);
  await f.add('author');
  const source=await f.stage('资料.rar',rar);
  const body='前文'.repeat(18000)+'尾部凭据';
  const text=await f.runtime.attachments.stageMarkdown(f.projectId,body,owner);
  const staged=await f.stage('未发送.txt','草稿不可见');
  await f.run('steward',[source,text]);
  assert.equal(existsSync(join(f.localDir,source.name)),false);
  await f.reopen();
  f.steps.push({name:'delegate_work',arguments:{employeeId:'author',task:'核对之前发在本群的附件'}},
    read(),read(source.id,'资料/核验.md'),read(text.id,undefined,{offset:36000}),read(staged.id));
  const {members}=await f.run('steward');
  assert.ok(members.some(row=>row.employeeId==='author' && row.status==='succeeded'),JSON.stringify(members));
  const [list,member,page,hidden]=results(f);
  assert.deepEqual(list.files.map(item=>item.id),[source.id,text.id]);
  assert.equal(member.text,'本月凭据核验通过');
  assert.equal(page.text,'尾部凭据');
  assert.ok(hidden.error);
  assert.deepEqual(f.paths.map(row=>row.bytes),[rar,Buffer.from(body)]);
  for (const {path,mode} of f.paths) {
    if (process.platform!=='win32') assert.equal(mode & 0o222,0);
    assert.equal(existsSync(path),false);
  }
  assert.doesNotMatch(JSON.stringify(f.runtime.workspaceStore.listMessages(f.projectId)),/inputs-|草稿不可见/);
});

test('U-167 · 员工分页读取自动生成的长文保留开头 BOM 和 ANSI 控制符，普通导入仍检查二进制',async t=>{
  const f=fixture(t);
  const body='\uFEFF\x1b[31m日志\x1b[0m\r\n'+'正文🧾'.repeat(8500)+'\x1b[0m尾注';
  const file=await f.runtime.attachments.stageMarkdown(f.projectId,body,owner);
  f.steps.push(read(file.id,undefined,{limit:16000}),read(file.id,undefined,{offset:16000}));
  await f.run('steward',[file]);
  const [first,last]=results(f);
  assert.equal(first.nextOffset,16000);
  assert.equal(last.nextOffset,null);
  assert.equal(first.text+last.text,body);
  const imported=await f.stage(file.name,body);
  await assert.rejects(f.runtime.attachments.readPage(f.projectId,imported.id),/Binary content/);
});

test('U-161 · 新加入员工可读已发群文件，不继承限人附件、未发附件或外部来源的权限',async t=>{
  const f=fixture(t);
  const file=await f.stage('凭证.7z',seven);
  await f.run('steward',[file]);
  const hidden=await f.stage('私有.txt','限制内容');
  const store=f.runtime.workspaceStore;
  store.appendMessage({roomId:f.projectId,attachments:[hidden],text:'仅原收件人',
    visibilityScope:'file_read_required',fileIds:[f.projectId],audience:[principalOf(owner),'local:steward']},owner);
  await f.add('late');
  f.steps.push(read(),read(file.id,'凭证.txt'),read(hidden.id));
  await f.run('late');
  const [list,result,denied]=results(f);
  assert.deepEqual(list.files.map(row=>row.id),[file.id]);
  assert.equal(result.text,'读取7z凭证');
  assert.ok(denied.error);
  const peer={kind:'peer-human',callerId:'guest',nodeId:'d'.repeat(64)};
  await store.setMember(f.projectId,principalOf(peer),'member',owner);
  await store.setProjectGrant(f.projectId,principalOf(peer),{accessLevel:'chat_only',fileGrant:'chat_only',allowExternalDownload:false},owner);
  assert.doesNotMatch(JSON.stringify(store.visibleMessages(f.projectId,peer)),/凭证|限制内容/);
  f.requests.length=0;
  f.steps.push(read(),read(file.id));
  await f.run('late');
  assert.deepEqual(results(f)[0].files.map(row=>row.id),[file.id]);
  assert.match(results(f)[1].text,/读取7z凭证/);
  assert.doesNotMatch(JSON.stringify(f.requests),/限制内容|inputs-/);
  assert.doesNotMatch(JSON.stringify(store.visibleMessages(f.projectId,peer)),/凭证|限制内容/);
  store.updateEmployee('late',{tools:['write_project_file']},owner);
  assert.equal(store.capabilities(f.projectId,'local:late').fileGrant,'chat_only');
  f.requests.length=0;
  f.steps.push(read(),read(file.id));
  await f.run('late');
  assert.ok(results(f).length===2 && results(f).every(row=>row.error));
  assert.doesNotMatch(JSON.stringify(f.requests),/读取7z凭证|限制内容|inputs-/);
});

test('U-161 · 群与项目用同一隔离 Worker 读中文 RAR、7z、ZIP，大文档能越过摘要逐页读到最后',async t=>{
  const f=fixture(t);
  const long='甲'.repeat(4500)+'末尾凭证';
  const zip=writeZip([{name:'资料/说明.md',data:long},{name:'资料/条款.docx',data:docxCreate({paragraphs:['办公原件']})}]);
  for (const [relPath,bytes,archiveEntry,expected] of [
    ['资料.rar',rar,'资料/核验.md','本月凭据核验通过'],['凭证.7z',seven,'凭证.txt','读取7z凭证'],['附件.zip',zip,'资料/说明.md',long],
  ]) {
    const staged=await f.stage(relPath,bytes);
    assert.equal(staged.extractionStatus,'ready');
    assert.ok(staged.text.includes(archiveEntry));
    writeFileSync(join(f.localDir,relPath),bytes);
    const readProject=options=>f.runtime.fileGateway.readProjectFile({projectId:f.projectId,relPath,actor:owner,...options});
    assert.ok((await readProject({})).text.includes(archiveEntry));
    const first=await readProject({archiveEntry,limit:3});
    const last=await f.runtime.attachments.readPage(f.projectId,staged.id,first.nextOffset,5000,archiveEntry);
    assert.equal(first.text+last.text,expected);
    assert.equal(last.nextOffset,null);
    assert.match((await readProject({archiveEntry:'../其他.txt'})).text,/不安全/);
    if (relPath.endsWith('.zip')) assert.match((await readProject({archiveEntry:'资料/条款.docx'})).text,/办公原件/);
  }
});

test('U-161 · 加密、损坏、越界、解压炸弹均返回中文原因并保留原件',async t=>{
  const f=fixture(t);
  const encryptedZip=writeZip([{name:'材料.txt',data:'不应读取'}]);
  encryptedZip[6]|=1;
  encryptedZip[encryptedZip.readUInt32LE(encryptedZip.length-6)+8]|=1;
  const bad=writeZip([{name:'../越界.txt',data:'不应读取'}]);
  const bomb=writeZip([{name:'太大.txt',data:Buffer.alloc(11*1024*1024)}]);
  for (const [name,bytes,reason] of [
    ['加密.7z',encrypted,/加密/],['加密.zip',encryptedZip,/加密/],['损坏.rar',rar.subarray(0,36),/损坏/],
    ['越界.rar',Buffer.from('UmFyIRoHAQDFGjMyAwEAAIS5ZFAaAgIJBAkgyD4+0QAADS4uL+i2iueVjC50eHTkuI3lj6/op4EZsjo1AwUAAA==','base64'),/不安全/],
    ['越界.zip',bad,/不安全/],['炸弹.zip',bomb,/安全限制/],
  ]) {
    const file=await f.stage(name,bytes);
    assert.equal(file.extractionStatus,'unavailable',name);
    assert.match(file.extractionError,reason,name);
    assert.deepEqual(f.runtime.attachments.readBytes(f.projectId,file.id,owner).data,bytes);
    writeFileSync(join(f.localDir,name),bytes);
    const project=await f.runtime.fileGateway.readProjectFile({projectId:f.projectId,relPath:name,actor:owner});
    assert.match(project.text,reason,name);
    assert.doesNotMatch(project.text,/不应读取/);
  }
});

test('U-161 · 发文件后加人，原统筹下轮转交新成员仍能读取包内原件',async t=>{
  const f=fixture(t);
  const file=await f.stage('明细.rar',rar);
  await f.run('steward',[file]);
  await f.add('newcomer');
  f.steps.push({name:'delegate_work',arguments:{employeeId:'newcomer',task:'核对早先发送的资料'}},
    read(),read(file.id,'资料/核验.md'));
  const {members}=await f.run('steward');
  assert.ok(members.some(m=>m.employeeId==='newcomer' && m.status==='succeeded'),JSON.stringify({members,results:results(f)}));
  assert.equal(results(f)[1].text,'本月凭据核验通过');
});


test('U-161 · 成员扩充后，原成员的无关旧对话仍在连续上下文里',async t=>{
  const f=fixture(t);
  const store=f.runtime.workspaceStore;
  store.appendMessage({roomId:f.projectId,text:'上周确认每箱十二件',audience:[principalOf(owner),'local:steward']},owner);
  await f.run('steward',[await f.stage('明细.rar',rar)]);
  await f.add('newcomer');
  f.requests.length=0;
  await f.run('steward');
  assert.match(JSON.stringify(f.requests[0].messages),/上周确认每箱十二件/);
});
