import { existsSync, realpathSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { CrewLinkError } from './shared.mjs';
import { protectedName } from '../shared/protected-path.js';
import { portableSandbox } from './command-portable.mjs';

const macDirs = ['/usr/local/bin','/opt/homebrew/bin','/Library/Developer/CommandLineTools/usr/bin','/usr/bin','/bin','/usr/sbin','/sbin'];
const literal = path => '(literal ' + JSON.stringify(path) + ')';
const subtree = path => '(subpath ' + JSON.stringify(path) + ')';

// Seatbelt applies to descendants, including interpreters, package hooks and
// command substitutions. Only a separately approved job can reach the proxy.
function macProfile(cwd, write, inputs, port, extraTools, extra) {
  const read = ['/System/Library','/usr/lib','/usr/share','/usr/local/lib','/Library/Developer/CommandLineTools',
    '/Library/Frameworks/Python.framework','/opt/homebrew/Cellar','/opt/homebrew/opt','/opt/homebrew/lib',
    '/private/etc/ssl',join(homedir(),'Library/Python'),join(homedir(),'.local/lib'),...macDirs,cwd];
  const sensitive = ['[.]ssh','[.]aws','[.]gnupg','[.]azure','[.]kube','[.]docker','[.]config/gcloud',
    '[.]env([.][^/]*)?','[.]netrc','[.]npmrc','[.]pypirc','[.]git-credentials','[.]password-store','1password','bitwarden',
    'secrets?','credentials','keychains?','id_rsa','id_dsa','id_ecdsa','id_ed25519']
    .map(name=>name.replace(/[a-z]/g,c=>'['+c+c.toUpperCase()+']')).join('|');
  const systemCommands = ['sudo','su','shutdown','reboot','halt','poweroff','diskutil','newfs','mkfs','fdisk','launchctl','security','osascript'];
  return [
    '(version 1)','(deny default)','(allow sysctl-read)','(allow file-read-metadata)','(allow process-fork)',
    '(allow file-read* '+read.map(subtree).join(' ')+' '+['/','/dev/urandom','/dev/random','/private/etc/apache2/mime.types',...extraTools].map(literal).join(' ')+')',
    '(allow file-read* file-write* (literal "/dev/null"))',
    '(allow process-exec '+read.map(subtree).join(' ')+' '+extraTools.map(literal).join(' ')+')',
    '(deny process-exec (regex #"/('+systemCommands.join('|')+')$"))',
    write ? '(allow file-write* '+subtree(cwd)+')' : '',
    ...extra.map(({path,write})=>'(allow file-read* process-exec '+(write?'file-write* ':'')+literal(path)+')'),
    ...inputs.map(path=>'(allow file-read* '+literal(path)+')(deny file-write* '+literal(path)+')'),
    '(deny process-exec file-read* file-write* (regex #"/('+sensitive+')([.][Jj][Ss][Oo][Nn]|[.][Pp][Uu][Bb])?(/|$)" #"/[^/]+[.]('+
      ['pem','key','keychain','keychain-db','p12','pfx','kdbx?'].map(s=>s.replace(/[a-z]/g,c=>'['+c+c.toUpperCase()+']')).join('|')+')$"))',
    '(allow file-read* (literal "/private/etc/ssl/cert.pem"))',
    port ? '(allow network-outbound (remote ip "localhost:'+port+'"))' : '',
  ].join('\n');
}

export function sandboxCommand({platform,cwd,write,network,port,inputs,source,argv,extra=[]}) {
  const env = {LANG:'en_US.UTF-8',HOME:cwd,TMPDIR:cwd,
    GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_OPTIONAL_LOCKS:'0',GIT_PAGER:'cat',GIT_TERMINAL_PROMPT:'0',
    NODE_DISABLE_COMPILE_CACHE:'1',PYTHONDONTWRITEBYTECODE:'1',npm_config_userconfig:'/dev/null',npm_config_update_notifier:'false'};
  if (platform !== 'darwin') return portableSandbox({platform,cwd,write,network,inputs,source,argv,extra,env,protectedPattern:protectedName.source});
  if (!existsSync('/usr/bin/sandbox-exec')) throw new CrewLinkError('command/no-sandbox');
  const extraDirs = (process.env.PATH ?? '').split(':').filter(dir=>isAbsolute(dir) && !macDirs.includes(dir) && existsSync(join(dir,'rg')));
  const tools = extraDirs.flatMap(dir=>[join(dir,'rg'),realpathSync(join(dir,'rg'))]);
  env.PATH = [...macDirs,...extraDirs].join(':');
  env.PYTHONUSERBASE = join(homedir(),'Library/Python');
  if (port) env.HTTPS_PROXY = env.https_proxy = 'http://127.0.0.1:' + port;
  const profile = macProfile(cwd,write,inputs,port,tools,extra);
  const init = 'if ! command -v python >/dev/null; then python() { python3 "$@"; }; fi\n';
  // Retain the job's lifetime while shell background children are running.
  const script = init + source + '\n__crewlink_status=$?; wait; exit "$__crewlink_status"';
  return {file:'/usr/bin/sandbox-exec',args:['-p',profile,'/bin/bash','--noprofile','--norc','-c',script,'crewlink',...argv],env};
}
