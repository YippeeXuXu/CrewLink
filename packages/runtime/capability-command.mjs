import { homedir } from 'node:os';
import { unrestrictedHost, ownerRequest, delegatedProjectTask, delegatedPrivateTask } from './permission-policy.mjs';
import { lstatSync } from 'node:fs';
import { join, isAbsolute, resolve, relative, win32, sep, basename, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { CrewLinkError } from './shared.mjs';
import { inspectRoot } from './file-commit-gateway.mjs';
import { commandDirectory, localLabel, mentionedPaths, workspacePath } from './local-path.mjs';
import { isProtectedPath } from './protected-path.mjs';
import { publicDocumentUrl } from './capability-web.mjs';
import { commandNetwork } from './command-network.mjs';
import { sandboxCommand } from './command-sandbox.mjs';
import { runCommand } from './command-jobs.mjs';

const denied = () => { throw new CrewLinkError('command/blocked'); };
export const COMMAND_TIMEOUT_MS = 120_000;
export const MAX_COMMAND_TIMEOUT_MS = 600_000;

export function windowsCommandDirectory(input, services, base, inspect = lstatSync) {
  if (!/^[a-z]:[\\/]/i.test(input)) denied();
  const cwd = commandDirectory(input,services,base);
  let current = win32.parse(cwd).root;
  for (const part of cwd.slice(current.length).split('\\')) {
    current = win32.join(current,part);
    const stat = inspect(current);
    if (stat.isSymbolicLink() || !stat.isDirectory()) denied();
  }
  return cwd;
}

// These checks flag obvious policy violations before presenting a card. They
// never provide isolation. Only non-full-access runs use the OS sandbox.
function inspectCommand(command, args, full, autoReview) {
  const line = [command,...args].join(' ').normalize('NFKC');
  if (line.length > 16384 || /[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(line)
    || /(?:bearer\s|(?:password|passwd|api.?key|token|authorization|secret)["']?\s*[:=]|sk-[\w-]{10,}|gh[pousr]_|github_pat_|AKIA[A-Z0-9]{16}|find-(?:generic|internet)-password|\/dev\/(?:tcp|udp)|git\s+credential\b)/iu.test(line)) denied();
  const normalized = line.toLowerCase().replaceAll('\\','/').replace(/["']/g,'');
  if (/(?:^|[\s/;|&(`=])(?:mkfs(?:\.[\w-]+)?|newfs(?:_\w+)?|shutdown|reboot|poweroff|halt|diskutil|diskpart|fdisk|sfdisk|parted|wipefs|sudo|su|kexec|launchctl|osascript|security|format-volume|clear-disk|stop-computer|restart-computer)(?:\.exe)?(?=$|[\s;|&)`])/.test(normalized)
    || /\bdd\s+[^;|\n]*\b(?:if|of)\s*=|\bformat(?:\.com)?\s+[a-z]:|\/dev\/(?:r?disk\d|sd[a-z]|nvme\d)|\b(?:rm|rmdir|del|rd|remove-item)\s+[^;|&\n]*?(?:^|\s)(?:\/+|[a-z]:\/*|~|\$\{?home\}?|%userprofile%|[.]{1,2})(?:\/[*]*)?(?=$|[\s;|&)])/i.test(normalized)
    || /(?:^|[\s;|&])(?:curl|wget)\b[^\n|]*\|\s*(?:\/bin\/)?(?:ba|z)?sh\b/i.test(normalized)) denied();
  const parts = line.split(/[\s"'\x60()=,;|&<>]+/u).filter(Boolean);
  if (parts.some(isProtectedPath) || normalized.split(/[\s\x60()=,;|&<>]+/u).some(isProtectedPath)) denied();
  const verb = basename(parts[0] ?? '').replace(/\.exe$/i,'').toLowerCase();
  // Shell truncation and explicit script deletion can destroy originals just like rm.
  const clobber = autoReview && !args.length && /(?<![>])>(?![>&])/u.test(command.replace(/"(?:\\.|[^"\\])*"|'[^']*'/gu,''));
  const deletesFiles = /(?:\bos\.remove|\.(?:unlink(?:sync)?|rmtree|rmdir(?:sync)?|rm(?:sync)?|truncate(?:sync)?))\s*\(/iu.test(normalized);
  const destructive = clobber || deletesFiles || /(?:^|[\s/;|&(`])(?:rm|rmdir|del|remove-item|shred|truncate)\s|\bgit\s+(?:clean|reset\s+--hard|checkout\s+-f)\b|\bfind\b[^;|\n]*-delete\b/i.test(normalized);
  // A full-access relay uses the host network, but destructive commands still require confirmation.
  if (full) return {verb,network:false,confirm:destructive,risk:destructive?'high':'medium',parts,urls:[]};
  const urls = line.match(/https?:\/\/[^\s"'\x60<>|;)]+/gi) ?? [];
  for (const link of urls) {
    try { publicDocumentUrl(link); } catch { denied(); }
  }
  const network = !/^[\w.-]+\s+(?:--version|-V)\s*$/.test(line) && (/(?:^|[\s/;|&(`])(?:curl|wget|ssh|scp|sftp|nc|ncat|netcat|socat|telnet|gh|npx|pip3?|yarn|pnpm)(?:\.exe)?(?=$|[\s;|&)`])|\bgit\b[^|;\n]*?\s(?:push|fetch|clone|pull|ls-remote|submodule)\b|\bnpm\s+(?:i|ci|install|add|update|publish|exec|view|audit|pack)\b/i.test(normalized)
    || urls.length > 0);
  // Recognising inspection affects risk only. Everything else remains runnable
  // in the write sandbox, subject to the employee/project permission intersection.
  const read = !/[\n;<>$&`]/.test(line) && !/\b(?:-exec|-delete)\b|(?:^|\s)-(?:i|o|exec|ok|delete)\b/.test(line) &&
    line.split('|').every(stage=>/^\s*(?:(?:\/(?:usr\/)?bin\/)?(?:ls|wc|pwd|head|tail|cat|sort|uniq|du|file|echo|printf|date|whoami|sleep|find|rg|grep|sed|awk|cut|tr|which|stat|diff|uname|env)\b|git\s+(?:status|log|diff|show|ls-files|rev-parse|blame|grep|shortlog|describe)\b|[\w.-]+\s+(?:--version|-V)\s*$|node\s+--check\s)/i.test(stage));
  const confirm = network || destructive;
  const risk = confirm ? 'high' : read ? 'low' : /^(?:cp|mv)$/.test(verb) ? 'high' : 'medium';
  return {verb,network,confirm,risk,parts,urls};
}

// Recognize literal overwrite targets in inline scripts without evaluating them.
// Never turn an embedded path into an extra mount outside the working directory.
function inlineWrites(command,args,cwd) {
  const source = args.length ? args.join(' ') : command.replace(/\\(["'])/gu,'$1');
  const targets = [];
  for (const match of source.matchAll(/\bopen\s*\(\s*(["'])([^"'\n]+)\1\s*,\s*(?:mode\s*=\s*)?["']w[bt+]*["']|\bPath\s*\(\s*(["'])([^"'\n]+)\3\s*\)\s*\.\s*write_(?:text|bytes)\s*\(|\bwriteFile(?:Sync)?\s*\(\s*(["'])([^"'\n]+)\5/gu)) {
    const target = resolve(cwd,match[2] ?? match[4] ?? match[6]);
    const rel = relative(cwd,target);
    if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..'+sep) || isProtectedPath(target)) denied();
    targets.push(target);
  }
  return targets;
}

function subjects(cwd, command, args, parts, inputs, ctx, services, write, targets) {
  const extra = new Map();
  const paths = new Set();
  const tokens = args.length ? [command,...args] : [...command.matchAll(/"([^"\n]*)"|'([^'\n]*)'|[^\s"'|;&<>()`]+/g)].map(m=>m[1] ?? m[2] ?? m[0]);
  if (parts.includes('npm')) tokens.push('package.json');
  tokens.push(...targets);
  for (const token of tokens) {
    const arg = token.replace(/^[\w-]+=/,'');
    if (!arg || /^https?:\/\//i.test(arg) || inputs?.has(arg)) continue;
    if (isProtectedPath(arg) || /^~[\\/]/.test(arg)) denied();
    if (/\s/.test(arg) && !token.startsWith('/') && !lstatSyncSafe(cwd,arg)) continue;
    if (/^\/(?:usr\/(?:local\/)?bin|bin|opt\/homebrew\/bin)\/[\w.-]+$/.test(arg) || arg === '/dev/null') continue;
    const path = resolve(cwd,arg);
    const rel = relative(cwd,path);
    if (isAbsolute(rel) || rel==='..' || rel.startsWith('..'+sep)) {
      // Explicit file operands receive only a per-command, exact-path grant.
      // Never open a parent directory or follow a link to satisfy a command.
      const target = workspacePath(path,ctx,services,true);
      const stat = lstatSyncSafe('',target.path);
      if (!stat || !stat.isFile() || stat.nlink!==1) denied();
      inspectRoot(dirname(target.path));
      paths.add(target.path);
      extra.set(target.path,{path:target.path,scoped:target.scoped,write});
      continue;
    }
    let current = cwd;
    for (const part of rel.split(sep).filter(Boolean)) {
      current = join(current,part);
      const stat = lstatSyncSafe('',current);
      if (!stat) break;
      if (stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink!==1))) denied();
      if (stat.isFile()) paths.add(current);
    }
    if (/\.(?:[cm]?[jt]s|py|sh|rb|ps1|bat|cmd)$|^package\.json$/i.test(arg)) paths.add(path);
  }
  let replaceOriginal = false;
  const identity = [...paths].map(path=>{
    const stat = lstatSyncSafe('',path);
    if (stat && targets.includes(path)) replaceOriginal = true;
    return stat && [stat.dev,stat.ino,stat.size,stat.ctimeMs].join(':');
  });
  return {identity,extra:[...extra.values()],replaceOriginal};
}
function lstatSyncSafe(base,path) {
  try { return lstatSync(base ? join(base,path) : path,{throwIfNoEntry:false}); }
  catch (error) { if (!['ENAMETOOLONG','ENOTDIR'].includes(error.code)) denied(); }
}

// Direct and formally delegated internal owner tasks use the same host launcher.
// Keep CrewLink process secrets out of children while using the user's CLI paths.
function hostCommand(platform, command, args) {
  const windows = platform === 'win32';
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:CREWLINK_|ELECTRON_|NODE_OPTIONS$)|TOKEN|SECRET|PASSWORD|API_?KEY/i.test(key)));
  if (!windows) env.PATH = [join(homedir(),'.local','bin'), env.PATH, '/opt/homebrew/bin','/usr/local/bin','/usr/bin','/bin'].filter(Boolean).join(':');
  if (args.length) return {file:command.replace(/^~\//,homedir()+'/'),args,env};
  return windows ? {file:env.ComSpec || 'cmd.exe',args:['/d','/s','/c',command],env}
    : {file:'/bin/bash',args:['--noprofile','--norc','-c',command],env};
}

// This projection is ephemeral during guardian and owner approval. The
// command itself and its arguments never enter the approval or audit tables.
function commandPreview(command, args) {
  const quote = value => /^[\p{L}\p{N}_./:+@=-]+$/u.test(value) ? value : "'" + value.replaceAll("'", "'\\''") + "'";
  const source = args.length ? [command,...args].map(quote).join(' ') : command;
  return source.replace(/(https?:\/\/)[^\s/@]+@/gi,'$1[已隐藏]@')
    .replace(/((?:-{1,2}(?:[\w-]*(?:token|password|passwd|secret|api[-_]?key|credential|cookie|authorization)|user|proxy-user)|-u|-H|--header)(?:=|\s+))(?:"[^"]*"|'[^']*'|\S+)/gi,'$1[已隐藏]')
    .replace(/(?:\bsk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA(?=[A-Z0-9]{16})|AIza(?=[\w-]{20,}))[\w-]+/gi,'[已隐藏]');
}

export function commandPlan(ctx,{command,args=[],cwd:requested,timeoutMs=COMMAND_TIMEOUT_MS},services) {
  const runtime = {...services.commandRuntime};
  const platform = runtime.platform ?? process.platform;
  if (!['darwin','linux','win32'].includes(platform)) throw new CrewLinkError('command/no-sandbox');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_COMMAND_TIMEOUT_MS) denied();
  if (!ownerRequest(ctx) && !delegatedProjectTask(ctx,services) && !delegatedPrivateTask(ctx,services)) denied();
  const full = unrestrictedHost(ctx,services);
  if (typeof command !== 'string' || !command.trim() || !Array.isArray(args) || args.some(arg=>typeof arg !== 'string')) denied();
  const autoReview = services.store.effectiveEmployeePolicy(ctx.employeeId,ctx.projectId).reviewer === 'auto_review';
  const {verb,risk,network,confirm,parts,urls} = full && !ctx.delegationId
    ? {verb:basename(command.trim().split(/\s/)[0]),risk:'medium',network:false,confirm:false,parts:[],urls:[]}
    : inspectCommand(command,args,full,autoReview);
  if (network && (services.external || ctx.delegationId || ctx.delegated || ctx.readPublicMaterial)) denied();
  const project = ctx.projectId && services.store.getProject(ctx.projectId);
  const base = project?.localDir;
  const policy = () => JSON.stringify(services.store.effectiveEmployeePolicy(ctx.employeeId,ctx.projectId));
  const initial = policy();
  const inputs = !services.external && !network && ctx.attachmentInputs?.paths.size ? ctx.attachmentInputs : null;
  if (!requested && !base && !services.external && !full) {
    const roots = ctx.ownerPaths ?? mentionedPaths(ctx.ownerTask,services);
    requested = roots.find(path=>lstatSyncSafe('',path)?.isDirectory());
  }
  const scratch = !full && !requested && !ctx.projectId && inputs && inputs.scratch();
  if (!requested && !base && !scratch && !full) throw new CrewLinkError('command/cwd-required');
  const directory = process.platform==='win32' ? windowsCommandDirectory : commandDirectory;
  const workspace = scratch ? {scoped:true} : workspacePath(requested || base || homedir(),ctx,services);
  const cwd = full || workspace.scratch ? workspace.path : scratch || directory(workspace.path,services,base);
  const pinned = !full && inspectRoot(cwd).stat;
  const write = risk !== 'low';
  if (write && (ctx.delegationReadOnly || (ctx.delegationId && !services.canChange))) denied();
  const targets = autoReview && write ? inlineWrites(command,args,cwd) : [];
  const operands = () => full ? {extra:[]} : subjects(cwd,command,args,parts,inputs,ctx,services,write,targets);
  const initialOperands = operands();
  const original = JSON.stringify(initialOperands);
  const {extra,replaceOriginal} = initialOperands;
  const check = (started = false) => {
    if (policy() !== initial || services.store.getEmployee(ctx.employeeId)?.status !== 'active') denied();
    if (ctx.projectId) {
      const live = services.store.getProject(ctx.projectId);
      if (live?.status !== 'active' || live.localDir !== base) denied();
    }
    if (full) { if (!unrestrictedHost(ctx,services)) denied(); return; }
    const stat = inspectRoot(cwd).stat;
    if (stat.dev !== pinned.dev || stat.ino !== pinned.ino) denied();
    if (!started && JSON.stringify(operands()) !== original) denied();
  };
  const key = JSON.stringify([cwd,command.trim(),args,timeoutMs]);
  const digest = createHash('sha256').update(key).digest('hex').slice(0,12);
  const program = /^[a-z][\w.-]{0,32}$/i.test(verb) ? verb : '组合命令';
  const label = {low:'只读',medium:'本机处理',high:'高风险'}[risk];
  const action = /^(?:git|npm|yarn|pnpm)$/.test(program) && /^[a-z][a-z-]{0,24}$/i.test(parts[1] ?? '') ? ' ' + parts[1] : '';
  const detail = network ? '联网 ' + [...new Set(urls.map(url=>new URL(url).hostname))].join('、').slice(0,160)
    : confirm ? '删除或重置' : '';
  const resource = [label,program+action,detail,scratch?'附件临时目录':localLabel(cwd),...extra.map(item=>localLabel(item.path)),digest].filter(Boolean).join(' · ');
  return {verb,risk,write,network,confirm,replaceOriginal,scoped:workspace.scoped && extra.every(item=>item.scoped),check,operation:'local_command',
    directories:[...new Set([!workspace.scoped && cwd,...extra.filter(row=>!row.scoped).map(row=>dirname(row.path))].filter(Boolean))],
    commandInfo:{line:commandPreview(command,args),cwd,network:full || network,
      impact:network ? '可联网并写入文件，请核对外发内容与目的地' : confirm ? '可能删除或重置文件，操作可能无法撤回'
        : write ? '可写入工作目录，请核对原件是否会被改动' : '只读检查，不允许改写文件'},
    resource,key,async execute({signal,authorize}) {
      const proxy = network && platform === 'darwin' ? await commandNetwork() : null;
      try {
        authorize?.();
        check();
        const files = inputs ? [...inputs.paths.values()] : [];
        for (const path of files) inputs.check(path);
        // An explicit argv is data, including metacharacters. Only command text
        // without argv is interpreted as a complete shell program.
        const plan = full ? hostCommand(platform,command,args) : sandboxCommand({platform,cwd,write,network,extra,port:proxy?.port,inputs:files,
          source:args.length ? '"$@"' : command,argv:args.length ? [command,...args] : []});
        return await runCommand({...plan,cwd,inputs:files,timeoutMs,runtime,network:proxy,online:network,ctx,services,authorize,
          check:()=>check(true)},signal);
      } catch (error) { proxy?.close(); throw error; }
    }};
}
