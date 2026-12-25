import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, mkdtempSync, openSync, readSync, rmSync, unlinkSync, writeSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { CrewLinkError, principalOf, requireOwner } from './shared.mjs';

const inline = 64 * 1024;
const spoolLimit = 64 * 1024 * 1024;
const jobsByStore = new WeakMap();
const denied = () => { throw new CrewLinkError('command/blocked'); };
const owner = (ctx, services) => JSON.stringify([ctx.actor.kind, ctx.actor.callerId, ctx.roomId, ctx.employeeId, ctx.projectId, services.external]);
const jobsFor = store => {
  if (!jobsByStore.has(store)) jobsByStore.set(store,new Map());
  return jobsByStore.get(store);
};

// Redact before writing anything to disk. Never return an absolute spool path.
// Keep incomplete lines between chunks. For very long lines hold a lookahead
// and suppress the remainder of any credential spanning the cut.
function outputStream(cwd, inputs) {
  const decoder = new StringDecoder('utf8');
  const prefix = Buffer.alloc(inline);
  let bytes = 0, pending = '', hiding = false, overflow = false, fd, dir;
  const literals = [...inputs, cwd, homedir()].sort((a,b)=>b.length-a.length);
  const secret = /(?:(?:authorization["']?[ \t]*[:=][ \t]*["']?)?(?:bearer|basic)[ \t]+|\bsk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA(?=[A-Z0-9]{16})|AIza(?=[\w-]{20,})|(?:token|password|passwd|secret|api[_.-]?key|authorization)["']?[ \t]*[:=][ \t]*["']?)[^\s"']+/gi;
  function store(text) {
    if (!text || overflow) return;
    for (const path of literals) text = text.replaceAll(path, path === cwd ? '.' : path === homedir() ? '~' : '[附件]');
    const data = Buffer.from(text);
    let n = Math.min(data.length, spoolLimit - bytes);
    if (data.length > n) {
      overflow = true;
      while (n && (data[n] & 192) === 128) n--;
    }
    if (bytes < inline) data.copy(prefix,bytes,0,Math.min(n,inline-bytes));
    try {
      if (bytes + n > inline) {
        if (fd === undefined) {
          dir = mkdtempSync(join(tmpdir(),'crewlink-log-'));
          const path = join(dir,'output');
          fd = openSync(path,'wx+',0o600);
          if (process.platform !== 'win32') unlinkSync(path);
          let copied = 0;
          while (copied < bytes) copied += writeSync(fd,prefix,copied,bytes-copied);
        }
        let written = 0;
        while (written < n) written += writeSync(fd,data,written,n-written);
      }
      bytes += n;
    } catch {
      // A full volume must not crash the runtime or discard the in-memory prefix.
      overflow = true;
      bytes = Math.min(bytes,inline);
    }
  }
  function flush(final) {
    if (hiding) {
      const end = pending.search(/[\s"']/);
      if (end < 0) { pending = ''; return; }
      pending = pending.slice(end);
      hiding = false;
    }
    let cut = final ? pending.length : pending.lastIndexOf('\n') + 1;
    if (pending.length - cut > 96 * 1024) cut = pending.length - 8192;
    if (!cut) return;
    if (/[\uD800-\uDBFF]/.test(pending[cut-1])) cut--;
    for (const path of literals) {
      const at = pending.lastIndexOf(path,cut-1);
      if (at >= 0 && at + path.length > cut) cut = at;
    }
    let pos = 0, safe = '';
    for (const match of pending.matchAll(secret)) {
      if (match.index >= cut) break;
      safe += pending.slice(pos,match.index) + '[已隐藏]';
      pos = match.index + match[0].length;
      if (pos > cut) cut = pos;
      if (pos === pending.length && !final) hiding = true;
    }
    store(safe + pending.slice(pos,cut));
    pending = pending.slice(cut);
  }
  return {
    append(data) { if (!overflow) { pending += decoder.write(data); flush(false); } },
    finish() { pending += decoder.end(); flush(true); },
    read(offset = 0) {
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > bytes) denied();
      const size = Math.min(inline,bytes-offset);
      let data = prefix.subarray(offset,offset+size);
      if (fd !== undefined && offset + size > inline) {
        data = Buffer.alloc(size);
        if (readSync(fd,data,0,size,offset) !== size) denied();
      }
      if (size && (data[0] & 192) === 128) denied();
      const text = new StringDecoder('utf8').write(data);
      const end = offset + Buffer.byteLength(text);
      return { text, bytes, nextOffset:end < bytes ? end : null, overflow };
    },
    close() {
      if (fd !== undefined) { closeSync(fd); fd = undefined; }
      if (dir) rmSync(dir,{recursive:true,force:true});
    },
  };
}

export function hasCommandJobs(ctx, services) {
  const tasks = jobsByStore.get(services.store);
  if (!tasks?.size) return false;
  const key = owner(ctx,services);
  return [...tasks.values()].some(job=>job.owner === key);
}

export function jobPlan(ctx, args, services) {
  const {jobId, action, stream = 'stdout', offset = 0} = args;
  if (!['status','output','stop'].includes(action) || !['stdout','stderr'].includes(stream) ||
      Object.keys(args).some(key=>!['jobId','action',...(action==='output'?['stream','offset']:[])].includes(key))) denied();
  const job = jobsFor(services.store).get(jobId);
  if (!job || job.owner !== owner(ctx,services)) denied();
  return {jobControl:true, network:job.network, key:jobId, operation:'local_command', resource:'查看或停止本人的后台任务', risk:'low',
    check() {
      if (action !== 'stop') job.check();
      if (job.audience) {
        ctx.usesProjectFiles = true;
        ctx.allowedAudience = (ctx.allowedAudience ?? []).filter(id=>job.audience.has(id));
        if (!ctx.allowedAudience.length) denied();
      }
    },
    async execute() {
      if (action === 'stop') { job.stop(); await job.closed; }
      if (action === 'output') return {jobId,stream,offset,...job[stream].read(offset),state:job.state};
      return job.snapshot();
    }};
}

export function bindBackgroundCommand(ctx,services,{jobId,callId},onClose) {
  const job = jobsFor(services.store).get(jobId);
  if (!job || job.owner !== owner(ctx,services) || job.callId !== undefined) denied();
  const requester = principalOf(ctx.actor);
  try { services.ledger.backgroundCommand(ctx.runId,callId,jobId,requester); }
  catch (error) { job.stop(); throw error; }
  Object.assign(job,{requester,roomId:ctx.roomId,runId:ctx.runId,callId,external:services.external});
  job.closed.then(()=>{
    const {state,exitCode} = job.snapshot();
    let outcome = state === 'completed' ? 'succeeded' : state;
    try { services.ledger.finishCommand(jobId,outcome); }
    catch { outcome = 'outcome_unknown'; }
    onClose(outcome,exitCode);
  }).catch(()=>{ /* A closed audit store must not reject the child event loop. */ });
}

export async function desktopCommandJob(store,actor,input,ledger) {
  requireOwner(actor);
  const {roomId,runId,callId,jobId,action} = input;
  if (!['status','stop'].includes(action)) denied();
  const requester = principalOf(actor);
  const job = jobsByStore.get(store)?.get(jobId);
  if (!job) {
    const outcome = ledger?.commandOutcome(input,requester);
    if (!outcome || action !== 'status') denied();
    return {jobId,state:({succeeded:'completed',failed:'failed',stopped:'stopped'})[outcome] ?? 'unknown'};
  }
  if (job.external !== false || job.requester !== requester || job.runId !== runId || job.callId !== callId ||
      job.roomId !== roomId || (job.audience && !job.audience.has(requester))) denied();
  if (action === 'stop') {
    job.stop();
    await job.closed;
  }
  // Rechecking after an awaited stop prevents a concurrent revocation from exposing output.
  job.check();
  return job.snapshot();
}

export async function closeCommandJobs(store) {
  const jobs = [...jobsFor(store).values()];
  for (const job of jobs) job.stop();
  await Promise.all(jobs.map(job=>job.closed));
  for (const job of jobs) job.dispose();
}

export function runCommand({file,args,env,cwd,inputs,timeoutMs,runtime,check,authorize,network,online,ctx,services},signal) {
  const windows = (runtime.platform ?? process.platform) === 'win32';
  const launch = runtime.spawn ?? spawn;
  const jobs = jobsFor(services.store);
  const jobId = randomUUID(), stdout = outputStream(cwd,inputs), stderr = outputStream(cwd,inputs);
  const closed = Promise.withResolvers();
  signal?.throwIfAborted();
  const child = launch(file,args,{cwd,env,shell:false,detached:!windows,windowsHide:true,stdio:[(runtime.platform ?? process.platform) === 'darwin' ? 'ignore':'pipe','pipe','pipe']});
  child.stdin?.on('error',()=>{});
  const job = {owner:owner(ctx,services), check, network:online, audience:ctx.usesProjectFiles ? new Set(ctx.allowedAudience) : null, stdout, stderr, closed:closed.promise, state:'running', stop, snapshot, dispose};
  let timer, expiry, watch, foreground = true, ended = false, stopping = false, exitCode;
  const result = Promise.withResolvers();
  function snapshot() {
    const out = stdout.read(), err = stderr.read();
    const truncated = Boolean(out.nextOffset || err.nextOffset || out.overflow || err.overflow);
    return { ...(truncated || !foreground ? {jobId} : {}), state:job.state, exitCode,
      timedOut:!foreground, truncated, stdout:out.text, stderr:err.text,
      stdoutBytes:out.bytes, stderrBytes:err.bytes, stdoutNextOffset:out.nextOffset, stderrNextOffset:err.nextOffset,
      overflow:out.overflow || err.overflow };
  }
  function dispose() {
    clearTimeout(expiry);
    jobs.delete(jobId);
    stdout.close(); stderr.close();
  }
  function stop() {
    if (ended || stopping) return;
    stopping = true;
    child.stdin?.destroy();
    if (!child.pid) return;
    if (windows || runtime.spawn) { child.kill?.('SIGKILL'); return; }
    try { process.kill(-child.pid,'SIGKILL'); } catch { child.kill('SIGKILL'); }
  }
  function finish(code, error) {
    if (ended) return;
    ended = true;
    clearInterval(watch); clearTimeout(timer); network?.close();
    signal?.removeEventListener('abort',stop);
    stdout.finish(); stderr.finish();
    exitCode = code ?? -1;
    job.state = stopping ? 'stopped' : exitCode === 0 ? 'completed' : 'failed';
    const receipt = snapshot();
    if (error) result.reject(new CrewLinkError('command/unavailable'));
    else result.resolve(receipt);
    if (!error && receipt.jobId) {
      jobs.set(jobId,job);
      expiry = setTimeout(dispose,30 * 60_000);
      expiry.unref?.();
    } else dispose();
    closed.resolve();
  }
  child.stdout.on('data',stdout.append);
  child.stderr.on('data',stderr.append);
  child.once('error',error=>finish(null,error));
  child.once('close',code=>finish(code));
  timer = setTimeout(()=>{
    foreground = false;
    jobs.set(jobId,job);
    result.resolve(snapshot());
  },timeoutMs);
  watch = setInterval(()=>{
    try {
      if (authorize) authorize();
      else check();
    } catch { stop(); }
  },1000);
  watch.unref?.();
  signal?.addEventListener('abort',stop,{once:true});
  if (signal?.aborted) stop();
  return result.promise;
}
