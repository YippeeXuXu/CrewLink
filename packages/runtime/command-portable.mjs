import { win32 } from 'node:path';
import { existsSync } from 'node:fs';
import { CrewLinkError } from './shared.mjs';

// Linux and WSL2 use the same mount, process and network namespaces. Neither
// platform falls back to an unrestricted host shell when isolation is absent.
const bootstrap = String.raw`
import base64, ipaddress, json, os, re, select, socket, socketserver, subprocess, sys, tempfile, threading, unicodedata
spec = json.loads(base64.b64decode(sys.argv[1]))
base = os.path.realpath(os.getcwd())
bwrap = '/usr/bin/bwrap'
if not os.access(bwrap, os.X_OK): sys.exit(125)
env = spec['env']
env.update(HOME=base, TMPDIR='/tmp', PATH='/usr/local/bin:/usr/bin:/bin', LANG='C.UTF-8')
args = [bwrap, '--unshare-all', '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
        '--proc','/proc','--dev','/dev','--tmpfs','/tmp','--dir','/run']
for item in ['/usr','/bin','/lib','/lib64','/etc/ssl','/etc/ca-certificates','/etc/ld.so.cache','/etc/localtime']:
    if os.path.exists(item): args.extend(['--ro-bind',item,item])
args.extend(['--bind' if spec['write'] else '--ro-bind',base,base,'--chdir',base])
protected = re.compile(spec['protectedPattern'], re.I)
def fail(error): raise error
# Cover existing sensitive names and multiply-linked files inside the bind.
# No host home, parent directories, devices, WSL interop socket or SSH agent.
for parent, dirs, files in os.walk(base, onerror=fail):
    subdirs = set(dirs)
    for name in dirs[:] + files:
        path = os.path.join(parent,name)
        if os.path.islink(path): continue
        norm = unicodedata.normalize('NFKC', name)
        hidden = protected.fullmatch(norm) or protected.fullmatch(os.path.basename(parent)+'/'+norm)
        if name in subdirs and hidden:
            dirs.remove(name)
            args.extend(['--tmpfs',path,'--remount-ro',path])
        elif name not in subdirs and (hidden or os.stat(path).st_nlink != 1 or not os.path.isfile(path)):
            if not os.path.isfile(path): sys.exit(125)
            args.extend(['--ro-bind','/dev/null',path])
source, argv = spec['source'], spec['argv']
for item in spec['extra']:
    original = item['path']
    path = subprocess.check_output(['/usr/bin/wslpath','-u',original],text=True).strip() if spec['windows'] else original
    args.extend(['--bind' if item['write'] else '--ro-bind',path,path])
    source = source.replace(original,path)
    argv = [v.replace(original,path) for v in argv]
for i, original in enumerate(spec['inputs']):
    path = subprocess.check_output(['/usr/bin/wslpath','-u',original],text=True).strip() if spec['windows'] else original
    mounted = '/run/input-' + str(i)
    args.extend(['--ro-bind',path,mounted])
    source = source.replace(original,mounted)
    argv = [v.replace(original,mounted) for v in argv]
shell = ['/bin/bash','--noprofile','--norc','-c','if ! command -v python >/dev/null; then python() { python3 "$@"; }; fi\n'+source+'\n__crewlink_status=$?; wait; exit "$__crewlink_status"','crewlink'] + argv

def copy(a,b):
    while True:
        ready,_,_ = select.select([a,b],[],[],60)
        if not ready: return
        for src in ready:
            data = src.recv(65536)
            if not data: return
            (b if src is a else a).sendall(data)
class Tunnel(socketserver.StreamRequestHandler):
    def handle(self):
        self.connection.settimeout(15)
        line = self.rfile.readline(4096)
        match = re.fullmatch(rb'CONNECT ([a-zA-Z0-9.-]+):443 HTTP/1\.[01]\r\n',line)
        if not match: return
        host = match[1].decode().lower()
        if not re.fullmatch(r'(?:[a-z0-9-]+\.)+[a-z]{2,63}',host) or host.split('.')[-1] in ('local','localhost','internal','home','lan','onion','arpa'): return
        for _ in range(128):
            if self.rfile.readline(8192) == b'\r\n': break
        else: return
        ip = ipaddress.ip_address(socket.gethostbyname(host))
        if not ip.is_global or ip.is_multicast or ip.is_reserved: return
        with socket.create_connection((str(ip),443),timeout=20) as dest:
            self.wfile.write(b'HTTP/1.1 200 Connection Established\r\n\r\n')
            copy(self.connection,dest)

# The guest only has loopback. Expose one CONNECT broker via a private Unix socket.
relay = """
import socketserver, socket, os, threading, subprocess, sys, select
""" + spec['copy'] + """
class Relay(socketserver.BaseRequestHandler):
    def handle(self):
        with socket.socket(socket.AF_UNIX) as peer:
            peer.connect('/run/egress')
            copy(self.request,peer)
server = socketserver.ThreadingTCPServer(('127.0.0.1',0),Relay)
threading.Thread(target=server.serve_forever,daemon=True).start()
os.environ['HTTPS_PROXY'] = os.environ['https_proxy'] = 'http://127.0.0.1:%d' % server.server_address[1]
sys.exit(subprocess.call(sys.argv[1:], stdin=subprocess.DEVNULL))
"""
with tempfile.TemporaryDirectory() as temp:
    if spec['network']:
        endpoint = os.path.join(temp,'proxy')
        server = socketserver.ThreadingUnixStreamServer(endpoint,Tunnel)
        server.daemon_threads = True
        threading.Thread(target=server.serve_forever,daemon=True).start()
        args.extend(['--ro-bind',endpoint,'/run/egress'])
        shell = ['/usr/bin/python3','-I','-c',relay] + shell
    child = subprocess.Popen(args + ['--'] + shell,env=env,stdin=subprocess.DEVNULL)
    # Closing the Windows launcher pipe must also terminate its Linux descendants.
    while child.poll() is None:
        if select.select([sys.stdin],[],[],0.25)[0] and not os.read(0,1):
            child.kill()
            break
    sys.exit(child.wait())
`;

export function portableSandbox({platform,env,...spec}) {
  const windows = platform === 'win32';
  const root = /^[A-Za-z]:\\Windows$/i.test(process.env.SystemRoot) ? process.env.SystemRoot : 'C:\\Windows';
  const file = windows ? win32.join(root,'System32','wsl.exe') : '/usr/bin/python3';
  if (process.platform === platform && (!existsSync(file) || (!windows && !existsSync('/usr/bin/bwrap'))))
    throw new CrewLinkError('command/no-sandbox');
  const copy = bootstrap.slice(bootstrap.indexOf('def copy('),bootstrap.indexOf('class Tunnel'));
  const config = Buffer.from(JSON.stringify({...spec,windows,env,copy})).toString('base64');
  return {file, args:[...(windows ? ['--cd',spec.cwd,'--exec','/usr/bin/python3'] : []),'-I','-c',bootstrap,config],
    env:windows ? {SystemRoot:root,PATH:win32.join(root,'System32')} : {PATH:'/usr/bin:/bin',LANG:'C.UTF-8'}};
}
