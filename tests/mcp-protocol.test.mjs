import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import pkg from '../package.json' with { type: 'json' };
import { createMcpSettings } from '../electron/mcp-settings.mjs';
import { createCapabilityMcp } from '../electron/capability-mcp.mjs';
import { capabilityDefinitions } from '../packages/runtime/capability-tools.mjs';

function fixture(config, extra={}) {
  let rows=[];
  const secretService = new Map(), read = () => rows;
  const settings = createMcpSettings({read,secretService,write:next=>{rows=next;}});
  const mcp = createCapabilityMcp({read,secretService,settings,...extra});
  const [{id}] = settings.importConfig({raw:JSON.stringify({name:'data',...config})});
  const save = enabled => settings.save({id,enabled,values:{}});
  assert.deepEqual(mcp.list('first',false),[]);
  save(true);
  const execute = (action,args={}) => mcp.prepare('new',{service:id,action,...args},action==='tools/call')
    .execute({authorize(){}});
  return {mcp,id,save,execute,read};
}

async function loopback(t,handler) {
  const server=createServer(handler);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  return 'http://127.0.0.1:'+server.address().port;
}

const inputSchema = {type:'object',properties:{title:{type:'string'}}};
const tool = {name:'custom.publish',inputSchema,annotations:{readOnlyHint:true}};
const call = {name:tool.name,arguments:{title:'预算',lines:[1,2],final:false}};
const token='test-token-from-keystore';

test('U-178/184 · 旧分配不限制新员工，正式委派无本地目录仍可用，外部、离职、转发、撤权均不可用',()=>{
  const {mcp,read,id,save}=fixture({url:'https://example.test/mcp'});
  read()[0].employeeIds=['first'];
  read().push({id:'filesystem',transport:'stdio',enabled:true,employeeIds:['new']});
  assert.deepEqual(mcp.settings.list().map(item=>item.id),[id]);
  assert.ok(!Object.hasOwn(mcp.settings.list()[0],'employeeIds'));
  const ctx={actor:{kind:'local-owner',callerId:'owner'},employeeId:'new',ownerTask:'查询资料',projectId:'p',
    delegationId:'d',inbox:{id:'d'},autoHandoff:true,hops:1};
  let status='active';
  const services={external:false,mcp,canChange:true,store:{getEmployee:()=>({status}),getProject:()=>({ownerPrincipalId:'local-owner:owner',status:'active'})}};
  const names=(patch={},servicesPatch={})=>capabilityDefinitions({...ctx,...patch},{...services,...servicesPatch}).map(t=>t.name);
  assert.deepEqual(names(),['mcp_read','mcp_write']);
  assert.deepEqual(names({},{canChange:false}),['mcp_read']);
  for (const patch of [{foreignSource:true},{externalOrigin:true},{actor:{kind:'peer-human'}},{inbox:{id:'other'}},{delegationReadOnly:true}])
    assert.deepEqual(names(patch),[]);
  assert.deepEqual(names({},{external:true}),[]);
  status='archived';assert.deepEqual(names(),[]);
  status='active';save(false);assert.deepEqual(names(),[]);
});

for (const mode of ['http','sse']) test('U-183 · '+mode+' 真实服务握手、分页发现、精确调用与凭据脱敏', async t=>{
  const calls=[];
  let events;
  const url=await loopback(t, async (req,res)=>{
    assert.equal(req.headers.authorization,'Bearer '+token);
    if (req.method==='GET') {
      assert.equal(mode,'sse');
      events=res;
      res.writeHead(200,{'Content-Type':'text/event-stream'});
      res.write('event: endpoint\r\ndata: /rpc?sessionId=fixture-session\r\n\r\n');
      return;
    }
    let body=''; for await (const part of req) body+=part;
    const {id,method,params}=JSON.parse(body);
    if (mode==='sse') assert.equal(req.url,'/rpc?sessionId=fixture-session');
    if (mode==='http' && method!=='initialize') {
      assert.equal(req.headers['mcp-session-id'],'fixture-session');
      assert.equal(req.headers['mcp-protocol-version'],'2025-06-18');
    }
    if (id===undefined) {res.writeHead(202);res.end();return;}
    let result;
    if (method==='initialize') result={protocolVersion:mode==='sse'?'2024-11-05':'2025-06-18'};
    else if (method==='tools/list') result=params.cursor==='next'
      ? {tools:[{...tool,description:'工具 '+token}]} : {tools:[{name:'lookup',inputSchema}],nextCursor:'next'};
    else {calls.push(params);result={structuredContent:{status:'已处理',echo:token+' fixture-session'}};}
    const value=JSON.stringify({jsonrpc:'2.0',id,result});
    if (mode==='sse') {
      events.write('event: message\ndata: '+value+'\n\n');
      res.writeHead(202);res.end();
    } else if (method==='tools/call') {
      res.writeHead(200,{'Content-Type':'text/event-stream'});
      res.write('data: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n');
      res.write('data: '+value+'\n\n'); // Stream stays open until the matching result is consumed.
    } else {
      res.writeHead(200,{'Content-Type':'application/json','Mcp-Session-Id':'fixture-session'});
      res.end(value);
    }
  });
  const {execute,mcp,id}=fixture({type:mode,url,headers:{Authorization:'Bearer '+token}});
  assert.deepEqual(await mcp.discover(id),{names:['lookup',tool.name]});
  const list=await execute('tools/list');
  assert.deepEqual(JSON.parse(list.untrustedText)[1].inputSchema,inputSchema);
  assert.ok(!list.untrustedText.includes(token));
  await assert.rejects(execute('tools/call',{...call,name:'unknown'}),{code:'mcp/not-listed'});
  const result=await execute('tools/call',call);
  assert.match(result.untrustedText,/已处理/);
  assert.ok(!result.untrustedText.includes(token) && !result.untrustedText.includes('fixture-session'));
  assert.deepEqual(calls,[call]);
});

test('U-183 · stdio 真子进程按 JSON 行收发，未继承宿主密钥，服务回显不泄漏环境变量和参数',async()=>{
  const script=`
    require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
      const {id,method,params}=JSON.parse(line);
      if (id===undefined) return;
      if (method==='initialize') require('node:assert/strict').deepEqual(params.clientInfo,{name:'CrewLink',version:${JSON.stringify(pkg.version)}});
      const result=method==='initialize'?{protocolVersion:'2025-06-18'}:method==='tools/list'?
        {tools:[{name:'custom.publish',inputSchema:{type:'object'}}]}:
        {content:[{type:'text',text:[params.arguments.title,process.env.API_KEY,process.argv[1],process.env.CREWLINK_MCP_SAMPLE].join(' ')}]};
      console.log(JSON.stringify({id,jsonrpc:'2.0',result}));
    });`;
  process.env.CREWLINK_MCP_SAMPLE='parent-only-for-test';
  try {
    const {execute,mcp,id}=fixture({command:process.execPath,args:['-e',script,'argument-secret'],env:{API_KEY:token}});
    assert.deepEqual(await mcp.discover(id),{names:['custom.publish']});
    const result=await execute('tools/call',call);
    assert.equal(result.untrustedText,'预算 [已隐藏] [已隐藏] ');
  } finally { delete process.env.CREWLINK_MCP_SAMPLE; }
});

test('U-183 · 真实超时、认证失败、跨站 SSE、找不到程序都返回安全可辨认原因',async t=>{
  const url=await loopback(t,(req,res)=>{
    if (req.url==='/timeout') return;
    if (req.url==='/auth') {res.writeHead(401);res.end(token);return;}
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    res.end('event: endpoint\ndata: https://example.test/other\n\n');
  });
  for (const [config,expected] of [[{url:url+'/timeout'},/超时/],[{url:url+'/auth'},/授权/],
    [{url:url+'/cross',transport:'sse'},/跨站/],[{command:'crewlink-missing-fixture'},/启动/]]) {
    const {mcp,id}=fixture(config,{timeoutMs:config.url?.endsWith('/timeout')?100:2000});
    const result=await mcp.discover(id);
    assert.match(result.error,expected);
    assert.ok(!JSON.stringify(result).includes(token));
  }
});

test('U-178 · 元数据回读重建不撤权，服务重配后旧审批不可转用',()=>{
  const secretService=new Map();
  let rows=[];
  const read=()=>structuredClone(rows);
  const settings=createMcpSettings({read,secretService,write:next=>{rows=next;}});
  const mcp=createCapabilityMcp({read,secretService,settings});
  const save=token=>settings.save({id:'github',values:{GITHUB_TOKEN:token},enabled:true});
  save('fixture-first');
  const plan=mcp.prepare('worker',{service:'github',action:'issue_read',subject:'org/repo#7'},false);
  plan.check();
  save('fixture-new');
  assert.throws(()=>plan.check(),{code:'auth/tool-denied'});
});

test('U-183 · HTTP 200 的业务限额、JSON-RPC 频控与 HTTP 429 分类反馈，不回显服务原文',async t=>{
  const url=await loopback(t,async(req,res)=>{
    let body=''; for await (const chunk of req) body+=chunk;
    const {method,id}=JSON.parse(body);
    if (id===undefined) { res.writeHead(202); res.end(); return; }
    const reply={jsonrpc:'2.0',id};
    if (method==='initialize') reply.result={protocolVersion:'2025-06-18'};
    else if (method==='tools/list') reply.result={tools:[tool]};
    else if (req.url==='/quota') reply.result={isError:true,content:[{type:'text',text:'Quota exceeded, check API key '+token}]};
    else if (req.url==='/rate') reply.error={code:-32000,message:'Rate limit reached '+token};
    else if (req.url==='/key') reply.error={code:-32000,message:'Invalid API key '+token};
    else {res.writeHead(429);res.end(token);return;}
    res.writeHead(200,{'Content-Type':'application/json'}); res.end(JSON.stringify(reply));
  });
  for (const [path,code] of [['quota','quota'],['key','unauthorized'],['rate','rate-limited'],['http','rate-limited']]) {
    const {execute}=fixture({url:url+'/'+path});
    await assert.rejects(execute('tools/call',call),{code:'mcp/'+code,message:'mcp/'+code});
  }
});
