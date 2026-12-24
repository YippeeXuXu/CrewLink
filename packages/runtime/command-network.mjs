import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { connect } from 'node:net';
import { lookup } from 'node:dns';
import { once } from 'node:events';
import { publicDocumentUrl, publicLookup } from './capability-web.mjs';

// Only the host reads the OS proxy. Never let commands choose the broker's
// upstream. DNS in a delegated CONNECT tunnel belongs to that trusted proxy.
async function systemProxy() {
  if (process.platform !== 'darwin') return;
  const {stdout} = await promisify(execFile)('/usr/sbin/scutil',['--proxy'],{env:{},timeout:2000});
  if (!/^\s*HTTPSEnable\s*:\s*1\s*$/m.test(stdout)) return;
  if (!/^\s*HTTPSProxy\s*:\s*(?:127\.0\.0\.1|localhost)\s*$/m.test(stdout)) return;
  const port = Number(/^\s*HTTPSPort\s*:\s*(\d+)\s*$/m.exec(stdout)?.[1]);
  if (port >= 1 && port <= 65535) return port;
}

// Commands see only this job's port. Direct connections pin the checked address.

export async function commandNetwork({resolve = lookup, proxyPort = undefined} = {}) {
  if (proxyPort === undefined) proxyPort = await systemProxy();
  const sockets = new Set();
  let closed = false;
  function track(socket) {
    sockets.add(socket);
    socket.on('error',()=>socket.destroy());
    socket.once('close',()=>sockets.delete(socket));
    return socket;
  }
  const server = createServer((_request,response)=>response.writeHead(403).end());
  server.on('connection',track);
  server.on('connect',(request,client,head)=>{
    const reject = () => client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    if (!/^[a-z0-9.-]+:443$/i.test(request.url)) return reject();
    let hostname;
    try { ({hostname} = publicDocumentUrl('https://' + request.url + '/')); }
    catch { return reject(); }
    const relay = (error,address)=>{
      if (closed || client.destroyed) return;
      if (error) return reject();
      const upstream = track(connect(proxyPort ? {host:'127.0.0.1',port:proxyPort} : {host:address,port:443}));
      upstream.once('error',()=>client.destroy());
      client.once('close',()=>upstream.destroy());
      upstream.once('connect',()=>{
        if (proxyPort) upstream.write('CONNECT ' + hostname + ':443 HTTP/1.1\r\nHost: ' + hostname + ':443\r\n\r\n');
        else client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        client.pipe(upstream).pipe(client);
      });
    };
    if (!proxyPort) return publicLookup(hostname,{},relay,resolve);
    // A configured loopback proxy may own synthetic DNS (198.18/15). Only
    // delegate the validated name in that case, never dial the synthetic IP.
    resolve(hostname,{family:4},(error,address)=>{
      if (error) return reject();
      if (/^198\.(?:18|19)\./.test(address)) return relay();
      publicLookup(hostname,{},(err,ip)=>{
        if (err) return reject();
        hostname = ip;
        relay();
      },(_host,_options,done)=>done(null,address));
    });
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  return {port:server.address().port, close() {
    closed = true;
    server.close();
    for (const socket of sockets) socket.destroy();
  }};
}
