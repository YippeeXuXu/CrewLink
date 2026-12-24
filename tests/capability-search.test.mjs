import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import pkg from '../package.json' with { type: 'json' };
import { searchWeb, publicLookup, publicGet, readPage, submittedPages } from '../packages/runtime/capability-web.mjs';

const html = body=>new Response(body,{headers:{'content-type':'text/html; charset=UTF-8'}});
const wiki = ()=>Response.json({query:{search:[{pageid:12,title:'百科条目',snippet:'<b>百科</b> 摘要'}]}});
const defaults = {endpoint:'',key:''};

test('DuckDuckGo HTML and Lite return clean public sources, without duplicates, secrets or private addresses',async()=>{
  const calls=[];
  const fetchFn=async(url,opts)=>{
    calls.push([url,opts]);
    return html(`
      <a class="result__a" href="https://127.0.0.1/private">localhost</a>
      <a class="result__a" href="https://docs.example.org/?token=test">private</a>
      <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.example.org%2Fguide%3Fv%3D2&amp;rut=test"><b>Node</b> &amp; JS</a>
      <a class="result__snippet"><script>bad()</script> Version &#49; &amp; &#x32;</a>
      <a class="result__a" href="https://docs.example.org/guide?v=2">duplicate</a>
      <td><a href="https://news.example.org/story" class='result-link'>新闻</a></td>
      <td class="result-snippet">第二条摘要</td>
      <a href="https://another.example.org" class="result__a">超过数量</a>`);
  };
  const response=await searchWeb({query:'Node.js 中文',limit:2},{...defaults,fetchFn});
  assert.deepEqual(response.results,[
    {source:'https://docs.example.org/guide?v=2',title:'Node & JS',untrustedSnippet:'Version 1 & 2'},
    {source:'https://news.example.org/story',title:'新闻',untrustedSnippet:'第二条摘要'},
  ]);
  assert.equal(calls.length,1);
  const [url,opts]=calls[0];
  assert.equal(new URL(url).hostname,'html.duckduckgo.com');
  assert.equal(new URL(url).searchParams.get('q'),'Node.js 中文');
  assert.equal(opts.headers['User-Agent'],`CrewLink/${pkg.version} (desktop web search)`);
  assert.equal(opts.redirect,'error');
  assert.equal(opts.credentials,'omit');
  for (const limit of [0,1.5,Number.MAX_SAFE_INTEGER+1]) await assert.rejects(searchWeb({query:'Node',limit},{...defaults,fetchFn}));
  assert.equal(calls.length,1);
});

test('configured HTTPS search consumes JSON without putting its key in the URL or results',async()=>{
  const key='fixture-private-value';
  const result=await searchWeb({query:'公开资料',limit:1},{endpoint:'https://search.example.org/api',key,fetchFn:async(url,options)=>{
    assert.equal(new URL(url).searchParams.get('limit'),'1');
    assert.equal(url.includes(key),false);
    assert.equal(options.headers.Authorization,'Bearer '+key);
    return Response.json({web:{results:[
      {url:'https://service.example.org',title:key},
      {url:'https://library.example.org/item',title:'资源',description:'<b>资料</b>'},
    ]}});
  }});
  assert.deepEqual(result.results,[{source:'https://library.example.org/item',title:'资源',untrustedSnippet:'资料'}]);
});

test('timeout, rate limit, oversized, redirected, unavailable or empty search fall back without forwarding credentials',async()=>{
  for (const primary of [()=>new Promise(()=>{}),()=>new Response(null,{status:429}),
    ()=>html('a'.repeat(512*1024+1)),()=>Object.defineProperty(html('redirected'),'redirected',{value:true}),
    ()=>{throw new Error('offline');},()=>html('<html>no results</html>')]) {
    const calls=[];
    const result=await searchWeb({query:'资料',limit:2},{timeoutMs:30,endpoint:'https://search.example.org',key:'fixture',fetchFn:async(url,options)=>{
      calls.push({url,options});
      return calls.length===1 ? primary() : wiki();
    }});
    assert.equal(calls.length,2);
    assert.equal(new URL(calls[1].url).hostname,'zh.wikipedia.org');
    assert.equal(calls[1].options.headers.Authorization,undefined);
    assert.equal(result.results[0].source,'https://zh.wikipedia.org/?curid=12');
    assert.equal(result.fallback,'中文维基百科');
  }
});

test('search rejects private and ambiguous endpoints, DNS nonpublic answers and caller cancellation',async()=>{
  let calls=0;
  for (const endpoint of ['https://127.0.0.1','https://[::1]','https://2130706433','https://name.local','https://localhost',
    'http://insecure.example.org','https://user@valid.example.org','https://test.example.org:444/']) {
    await assert.rejects(searchWeb({query:'资料'},{endpoint,fetchFn:()=>{calls++;}}));
  }
  assert.equal(calls,0);
  const resolve = address=>new Promise(done=>publicLookup('public.example.org',{},(error,ip)=>done(error?'blocked':ip),
    (_host,opts,cb)=>{assert.equal(opts.family,4);cb(null,address);}));
  for (const address of ['127.0.0.1','10.0.0.1','172.18.0.4','192.168.1.3','169.254.169.254','100.64.0.2','198.18.0.1','::1','::ffff:127.0.0.1']) {
    assert.equal(await resolve(address),'blocked');
  }
  // Mock DNS at both edges of the shared address space (100.64.0.0/10).
  for (const address of ['100.63.255.255', '100.128.0.0']) assert.equal(await resolve(address), address);
  const ctrl = new AbortController();
  const result = searchWeb({query:'资料'},{...defaults,signal:ctrl.signal,fetchFn:async()=>{calls++;ctrl.abort();return wiki();}});
  await assert.rejects(result,{name:'AbortError'});
  assert.equal(calls,1);
});

test('explicit proxies receive only a public CONNECT authority, never credentials for the destination or a direct DNS retry', async t => {
  const calls = [], direct = [];
  const proxy = createServer();
  proxy.on('connect', (req, socket) => {
    calls.push([req.url, req.headers.authorization]);
    socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => proxy.close());
  const address = 'http://127.0.0.1:' + proxy.address().port;
  const request = (host, env) => publicGet('https://' + host + '/page', {
    env, signal: AbortSignal.timeout(3000), headers: { Authorization: 'Bearer fixture' },
    resolveHost(host, options, callback) {
      direct.push(host);
      assert.equal(options.family, 4);
      callback(null, '198.18.0.26');
    },
  });
  for (const host of ['localhost','a.localhost','machine.internal','server.local','localhost.','0.0.0.0','127.1',
    '2130706433','0x7f000001','10.0.0.1','172.16.0.1','172.31.0.1','192.168.1.1','169.254.169.254','198.19.0.1',
    '[::1]','[fc00::1]','[fd12::1]','[fe80::1]','[::ffff:127.0.0.1]']) {
    await assert.rejects(request(host, { HTTPS_PROXY: address }), { code: 'material/unavailable' });
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(direct, []);
  const host = 'docs.example.org';
  for (const name of ['HTTPS_PROXY','https_proxy','HTTP_PROXY','http_proxy']) {
    await assert.rejects(request(host, { [name]: address, NO_PROXY: 'notdocs.example.org,.example.org:80' }));
  }
  assert.deepEqual(calls, Array(4).fill([host + ':443', undefined]));
  assert.deepEqual(direct, []);
  for (const env of [{}, { HTTPS_PROXY: address, NO_PROXY: 'other.invalid,.example.org' },
    { http_proxy: address, no_proxy: 'DOCS.EXAMPLE.ORG:443' }, { HTTP_PROXY: address, NO_PROXY: '*' }]) {
    await assert.rejects(request(host, env), { code: 'material/unavailable' });
  }
  assert.deepEqual(direct, Array(4).fill(host));
  assert.equal(calls.length, 4);
});

test('search accepts reformulated office queries but never sends credentials, local paths or controls', async () => {
  const queries=[];
  const options={...defaults,fetchFn:async url=>{
    queries.push(new URL(url).searchParams.get('q'));
    return Response.json({results:[{title:'报价',url:'https://example.org/pricing'}]});
  }};
  const query='R&D / A/B 测试，官网报价（2026）：“企业版” + C++? '+ '产品方案对比 '.repeat(36);
  await searchWeb({query}, options);
  assert.deepEqual(queries,[query]);
  for (const query of ['   ','A'.repeat(241),'设备\n报价','设备\u202e报价','Bearer abc','sk-example','API_KEY=example',
    '资料 /Users/example/report.txt','~/.ssh/id_rsa','secrets.json','客户 .env.local','C:\\docs\\成本.xlsx']) {
    await assert.rejects(searchWeb({query},options));
  }
  assert.equal(queries.length,1);
});

test('U-203 · 网页编号与 GitHub 来源在中文说明前结束，显式地址保留中文路径',async()=>{
  const {submittedLinks}=await import('../packages/runtime/public-material.mjs');
  const page='https://www.court.gov.cn/zixun/xiangqing/233181.html';
  const repo='https://github.com/example/docs';
  assert.deepEqual(submittedPages(page+'（仅查阅了部分内容）和 '+page+'相关资料'),[page]);
  assert.deepEqual(submittedPages('[公告](https://example.org/资料)'),['https://example.org/资料']);
  assert.deepEqual(submittedLinks(repo+'相关资料、《'+repo+'》').map(item=>item.url),[repo]);
  assert.deepEqual(submittedLinks('[原文]('+repo+'/blob/main/说明.md)').map(item=>item.url),[repo+'/blob/main/说明.md']);
});

test('document reads follow five public HTTPS redirects, preserving source and rechecking authority on each hop',async()=>{
  const url='https://example.org/guide?page=3&lang=zh#intro';
  assert.deepEqual(submittedPages('查阅 '+url+'。'),[url]);
  const requests=[];
  let checks=0;
  const page=await readPage({url},{authorize:()=>checks++,publicFetch:async (link,options)=>{
    requests.push(link);
    assert.equal(options.redirect,'manual');
    assert.equal(options.credentials,'omit');
    assert.equal(options.headers?.Authorization,undefined);
    const status=[301,302,303,307,308][requests.length-1];
    return status ? new Response(null,{status,headers:{Location:requests.length===1?
      '//docs.example.org/v2?article=1#p':'?article='+requests.length}}) : html('文'.repeat(220000));
  }});
  assert.equal(requests[0],url.split('#')[0]);
  assert.equal(requests[5],'https://docs.example.org/v2?article=5');
  assert.equal(checks,6);
  assert.equal(page.source,url);
  assert.equal(page.untrustedText.length,220000);
  assert.equal(page.truncated,false);
  const source='文'.repeat(500001)+'尾部';
  const options={authorize(){},publicFetch:async()=>html(source)};
  const first=await readPage({url},options);
  const tail=await readPage({url,offset:first.nextOffset},options);
  assert.equal(first.truncated,true);
  assert.equal(tail.nextOffset,null);
  assert.equal(first.untrustedText+tail.untrustedText,source);
});

test('document reads stop at private or credentialed redirects, six hops, revocation and the 2 MiB budget',async()=>{
  const url='https://example.org/article';
  const redirect=location=>new Response(null,{status:302,headers:{location}});
  for (const target of ['http://example.org/','https://docs.local/','https://127.0.0.1/', 'https://[::1]/',
    '//192.168.1.1/doc','https://user:pass@example.org/','https://example.org/?%74oken=hidden',
    'https://example.org/?api_key=hidden','https://example.org/?auth=hidden','https://example.org/#access_token=hidden']) {
    let calls=0;
    assert.deepEqual(submittedPages(target),[]);
    await assert.rejects(readPage({url},{publicFetch:async()=>{calls++;return redirect(target);}}));
    assert.equal(calls,1);
  }
  let calls=0;
  await assert.rejects(readPage({url},{publicFetch:async()=>{calls++;return redirect('/next');}}));
  assert.equal(calls,6);
  let revoked=false;
  await assert.rejects(readPage({url},{authorize:()=>{if(revoked) throw Error('revoked');},
    publicFetch:async()=>{revoked=true;return redirect('https://other.example.org/');}}),/revoked/);
  for (const response of [html('x'.repeat(2*1024*1024+1)),new Response('x',{headers:{'content-length':String(2*1024*1024+1)}})]) {
    await assert.rejects(readPage({url},{publicFetch:async()=>response}),{code:'material/too-large'});
  }
});

test('GitHub reader accepts normal parameters and anchors and rechecks raw redirects',async()=>{
  const {readPublicText,submittedLinks}=await import('../packages/runtime/public-material.mjs');
  const url='https://github.com/example/docs/blob/main/guide.md?plain=1#L42';
  assert.equal(submittedLinks(url)[0].url,url);
  const paths=[];
  const result=await readPublicText(url,{fetchFn:async link=>{
    paths.push(link);
    return paths.length===1 ? new Response(null,{status:307,headers:{location:'/example/docs/main/new.md'}})
      : new Response('正文'.repeat(100000));
  }});
  assert.equal(result.source,url);
  assert.equal(result.truncated,true);
  assert.deepEqual(paths,['https://raw.githubusercontent.com/example/docs/main/guide.md',
    'https://raw.githubusercontent.com/example/docs/main/new.md']);
  await assert.rejects(readPublicText(url,{fetchFn:async()=>new Response(null,{status:301,headers:{location:'https://server.internal/x'}})}));
});

test('U-175 · 系统代理接管公网 CONNECT，直连拒绝代理合成地址，不向代理解析器发送搜索词', async t => {
  const {systemPublicGet, webFailure} = await import('../packages/runtime/capability-web.mjs');
  const proxy = createServer(), routes = [], tunnels = [];
  proxy.on('connect',(req,socket)=>{
    tunnels.push(req.url);
    socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
  });
  await new Promise(resolve=>proxy.listen(0,'127.0.0.1',resolve));
  t.after(()=>proxy.close());
  const options = { env:{}, signal:AbortSignal.timeout(3000),
    resolveHost:(_host,_opts,done)=>done(null,'198.18.0.1') };
  const url = 'https://example.org/page?q=office';
  const get = systemPublicGet(async origin=>{
    routes.push(origin);
    return 'PROXY 127.0.0.1:' + proxy.address().port + '; DIRECT';
  });
  await assert.rejects(get(url,options));
  assert.deepEqual(routes,['https://example.org/']);
  assert.deepEqual(tunnels,['example.org:443']);
  await assert.rejects(systemPublicGet(async ()=>'DIRECT')(url,options), e=>/非公网地址/.test(webFailure(e)));
  await assert.rejects(get('https://127.0.0.1/',options));
  assert.equal(routes.length,1);
  const {CrewLinkError}=await import('../packages/runtime/shared.mjs');
  assert.doesNotMatch(webFailure(new CrewLinkError('material/unavailable','token=fake-secret')),/fake-secret/);
});

test('U-175 · 真实 HTTP 回环连续读 18 次，重定向逐跳校验，处理中文旧编码、限流和搜索',async t=>{
  const {webFailure,validSearchQuery,publicDocumentUrl} = await import('../packages/runtime/capability-web.mjs');
  const server = createServer((req,res)=>{
    if (req.url === '/start') { res.writeHead(302,{Location:'/page'}); return res.end(); }
    if (req.url === '/limit') { res.writeHead(429); return res.end('token=private'); }
    if (req.url.startsWith('/search?')) {
      res.writeHead(200,{'Content-Type':'application/json'});
      return res.end(JSON.stringify({results:[{title:'公开资料',url:'https://example.org/start'}]}));
    }
    res.writeHead(200,{'Content-Type':'text/html; charset=gb2312'});
    res.end(Buffer.from('3c703ed6d0cec43c2f703e','hex'));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const publicFetch = (url,opts)=>{
    const target = new URL(url);
    assert.equal(target.origin,'https://example.org');
    return fetch('http://127.0.0.1:'+server.address().port+target.pathname+target.search,opts);
  };
  const {results}=await searchWeb({query:'公开资料'},{fetchFn:publicFetch,endpoint:'https://example.org/search',key:''});
  let checked=0;
  for (let i=0;i<18;i++) {
    const page=await readPage({url:results[0].source},{publicFetch,authorize:()=>checked++});
    assert.equal(page.untrustedText,'中文');
  }
  assert.equal(checked,36);
  await assert.rejects(readPage({url:'https://example.org/limit'},{publicFetch}),
    error=>webFailure(error).includes('429') && !webFailure(error).includes('private'));
  for (const data of ['员工 13800138000','name@example.org','密码：abc','/Users/example/private']) {
    assert.equal(validSearchQuery(data),false);
    assert.throws(()=>publicDocumentUrl('https://example.org/?q='+encodeURIComponent(data)));
  }
});
