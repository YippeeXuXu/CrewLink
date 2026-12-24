import { homedir } from 'node:os';
import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, posix, relative, win32, resolve } from 'node:path';
import { validateRelativeDeliverablePath, validateRelativeReadPath } from '../core/contracts/file-gateway.mjs';
import { isProtectedPath } from './protected-path.mjs';
import { delegatedPrivateTask, directOwnerTask, unrestrictedHost } from './permission-policy.mjs';
import { CrewLinkError } from './shared.mjs';

const blocked = () => { throw new CrewLinkError('file/protected-path'); };
const drive = /^[a-z]:[\\/]/i;
const paths = path => drive.test(path) ? win32 : posix;
const systemRoot = /^\/(?:system|usr|etc|bin|sbin|boot|dev|proc|sys|root|opt|run|library|applications|volumes\/macintosh hd|private\/(?:etc|system))(?:\/|$)/i;
const windowsRoot = /^(?:windows|program files(?: \(x86\))?|programdata|system volume information|\$recycle\.bin|recovery|boot|perflogs)$/i;

export function pathKey(path) {
  let key = paths(path).normalize(path).normalize('NFC').replaceAll('\\','/').replace(/\/$/,'');
  if (process.platform === 'darwin') key = key.replace(/^\/(tmp|var)(?=\/|$)/, '/private/$1');
  return drive.test(path) || process.platform === 'darwin' ? key.toLowerCase() : key;
}
export function inside(root, path) {
  if (!root) return false;
  const parent = pathKey(root), child = pathKey(path);
  return child === parent || child.startsWith(parent + '/');
}

export function localPath(input, {store,dataDir} = {}, reading = false, projectRoot) {
  if (typeof input !== 'string' || !input || /[\x00-\x1f\u202a-\u202e\u2066-\u2069]/u.test(input)
    || input.split(/[\\/]/).includes('..') || /^[/\\]{2}/.test(input)) blocked();
  let path = input.replace(/^(?:~\/)?桌面(?=\/|$)/,'~/Desktop').replace(/^(?:~\/)?文稿(?=\/|$)/,'~/Documents');
  if (path.startsWith('~/')) path = homedir() + path.slice(1);
  const api = paths(path);
  if (api === posix && (path.includes('\\') || !posix.isAbsolute(path) || process.platform === 'win32')) blocked();
  if (process.platform === 'darwin') path = path.replace(/^\/(tmp|var)(?=\/|$)/, '/private/$1');
  const root = api.parse(path).root;
  if (api === win32 && !drive.test(root)) blocked();
  const raw = path.slice(root.length).replace(/[\\/]+$/, '');
  if (!raw || raw.split(/[\\/]/).includes('.')) blocked();
  path = api.normalize(path).replace(/[\\/]$/, '');
  const rel = path.slice(root.length);
  (reading && api !== win32 ? validateRelativeReadPath : validateRelativeDeliverablePath)(rel);
  const key = pathKey(path).normalize('NFKC').toLowerCase();
  if (isProtectedPath(path) || store?.canBindPath?.(path) === false) blocked();
  const managed = dataDir && projectRoot && inside(api.join(dataDir,'projects'),projectRoot) && inside(projectRoot,path);
  if (api === win32) {
    const parts = key.slice(3).split('/');
    if (windowsRoot.test(parts[0]) || parts.some(part=>/~\d/.test(part)) || (parts[0]==='users' && parts.length<3)
      || (!managed && parts.includes('appdata'))) blocked();
  } else if (systemRoot.test(key) || /^\/(?:private|private\/var|users|home|var|volumes)$/.test(key)
    || /^\/(?:private\/)?var\/(?!folders\/)/.test(key)) blocked();
  if (!managed && (/\/library\/application support\/crewlink(?:-preview)?(?:\/|$)/.test(key)
    || (dataDir && (inside(dataDir,path) || inside(path,dataDir))))) blocked();
  return path;
}

// Only the owner's current message supplies additional roots. A named file never grants its siblings.
export function mentionedPaths(task, services) {
  const roots = new Set();
  const pattern = /["“‘'\x60「]((?:[a-z]:[\\/]|(?:~|桌面|文稿)?\/)[^"”’'\x60」\n]{1,4096})["”’'\x60」]|(?<![^\s（(【\[：，。；、\p{Script=Han}])((?:[a-z]:[\\/]|(?:~|桌面|文稿)?\/)[^\s，。；、？！：)）】\]>"'”’\x60」]{1,4096})/giu;
  for (const match of task.matchAll(pattern)) {
    if (/[a-z]+:\/\/[^\s]*$/i.test(task.slice(Math.max(0,match.index-4096),match.index))) continue;
    try { roots.add(localPath(match[1] ?? match[2].replace(/[.,;!]+$/, ''), services, true)); }
    catch { /* Unusable or protected mention. */ }
  }
  for (const alias of ['桌面','文稿']) {
    if (new RegExp('(?<![/\\\\])' + alias + '(?![/\\\\])').test(task)) {
      try { roots.add(localPath(alias,services,true)); } catch { /* Protected home. */ }
    }
  }
  return [...roots];
}

export function workspacePath(input, ctx, services, reading = false) {
  const project = ctx.projectId && services.store.getProject(ctx.projectId);
  if (ctx.projectId && project?.status !== 'active') blocked();
  const base = project?.localDir;
  if (unrestrictedHost(ctx,services)) {
    const absolute = input.replace(/^(?:~|桌面|文稿)(?=\/|$)/, name => name === '~' ? homedir() : join(homedir(),name === '桌面' ? 'Desktop' : 'Documents'));
    const path = resolve(base || homedir(),absolute);
    return {path:process.platform === 'darwin' ? path.replace(/^\/(tmp|var)(?=\/|$)/, '/private/$1') : path,base,scoped:true};
  }
  if (base && !/^(?:[a-z]:|[\\/]|~\/|(?:桌面|文稿)(?:\/|$))/i.test(input)) {
    if (input.split(/[\\/]/).includes('..')) blocked();
    input = paths(base).join(base, input);
  }
  // Attachment work files belong to this invocation even though their parent
  // is in the application data directory. Never grant the parent itself.
  const scratch = !services.external && ctx.attachmentInputs?.paths.size && ctx.attachmentInputs.scratch();
  if (scratch && inside(scratch,input)) {
    const path = localPath(input,{},reading);
    if (!inside(scratch,path)) blocked();
    return {path,base,scoped:true,root:pathKey(path)===pathKey(scratch),scratch:true};
  }
  if (!base && !services.external && !/^(?:[a-z]:[\\/]|\/|~\/|(?:桌面|文稿)(?:\/|$))/i.test(input))
    throw new CrewLinkError('file/absolute-path-required');
  const path = localPath(input, services, reading, base);
  if (drive.test(path) !== (process.platform === 'win32')) blocked();
  if (services.external || (ctx.delegationId && !delegatedPrivateTask(ctx,services))) {
    if (!base) blocked();
    const api = paths(base), rel = api.relative(base, path);
    if (api.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + api.sep)) blocked();
    return {path,base,scoped:true,root:!rel};
  }
  const roots = [base, ...(ctx.ownerPaths ?? mentionedPaths(ctx.ownerTask,services))].filter(Boolean);
  const scope = roots.filter(root=>inside(root,path));
  if ((ctx.delegated || ctx.delegationId) && !scope.length) throw new CrewLinkError('file/outside-assignment');
  return {path,base,scoped:scope.length > 0,root:scope.every(root=>pathKey(root)===pathKey(path))};
}

export function localLabel(path) {
  const {basename,dirname} = paths(path);
  const safe = value => /^[\p{L}\p{N} _().（）-]{1,96}$/u.test(value)
    && !/(?:secret|password|token|api.?key|sk-|[a-z0-9_-]{30,})/i.test(value);
  if (path === homedir()) return '个人文件夹';
  const parent = basename(dirname(path));
  const show = safe(parent) && dirname(path) !== homedir() && !/^(?:[a-z]:)?[/\\](?:Users|home)[/\\][^/\\]+$/i.test(dirname(path));
  return (show ? parent + '/' : '') + (safe(basename(path)) ? basename(path) : '名称已隐藏');
}

export function commandDirectory(path, services, projectRoot) {
  const cwd = localPath(path,services,false,projectRoot);
  if ([homedir(),'/private/tmp','/tmp','/private/var/folders',join(homedir(),'Library')].some(path=>pathKey(path)===pathKey(cwd))) blocked();
  return cwd;
}

// Grant only a pinned directory selected by the actual operation. Unknown,
// mixed or broad roots may still be approved once. Never grant a guessed parent.
export function sessionDirectory(plan, ctx, services, policy) {
  if (plan.directories?.length !== 1 || plan.confirm || plan.risk !== 'low' ||
      !directOwnerTask(ctx,services.external) || ctx.externalOrigin || ctx.delegationReadOnly ||
      (plan.write && policy.sandbox === 'read_only')) return;
  try {
    const cwd = commandDirectory(plan.directories[0],services);
    if (!isAbsolute(cwd)) return;
    const path = realpathSync.native(cwd);
    // commandDirectory already normalizes macOS /tmp and /var aliases.
    if (relative(cwd,path) || dirname(path) === path) return;
    const home = realpathSync.native(homedir());
    if ([home,dirname(home),'/Volumes'].some(root => pathKey(root) === pathKey(path))) return;
    const stat = lstatSync(path);
    if (!stat.isDirectory()) return;
    const access = plan.commandInfo ? '执行只读命令' : plan.write ? '新建文件或目录' : '查阅文件和目录';
    const binding = JSON.stringify([ctx.actor.callerId,ctx.roomId,ctx.employeeId,ctx.projectId,
      ctx.projectId && services.store.getProject(ctx.projectId)?.localDir,policy.sandbox,policy.approval,policy.reviewer,access]);
    return {binding,path,dev:stat.dev,ino:stat.ino,access};
  } catch { return; }
}
