import { readFileSync } from 'node:fs';
import { relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const sessions = new WeakSet();
export function protectWindow(contents, rendererUrl, decrypt) {
  contents.on('devtools-opened', () => contents.closeDevTools());
  contents.on('before-input-event', (event, input) => {
    const key = input.key.toLowerCase();
    if (key === 'f12' || (key === 'i' && ((input.control && input.shift) || (input.meta && input.alt)))) event.preventDefault();
  });
  const session = contents.session;
  if (sessions.has(session)) return;
  const root = fileURLToPath(new URL('.',rendererUrl));
  // Keep the same file URL and IPC sender checks. Never expose arbitrary files to the page.
  session.protocol.handle('file', request => {
    const path = fileURLToPath(request.url);
    const name = relative(root,path).split(sep).join('/');
    const type = name === 'index.html' ? 'text/html' : name === 'crewlink-pcm.js' ? 'text/javascript'
      : /^assets\/[\w.-]+\.js$/.test(name) ? 'text/javascript'
      : /^assets\/[\w.-]+\.css$/.test(name) ? 'text/css' : null;
    if (!type) return new Response(null,{status:404});
    const bytes = name.startsWith('assets/') && name.endsWith('.js')
      ? decrypt('dist/renderer/'+name+'.enc') : decrypt.renderer ? decrypt.renderer('dist/renderer/'+name) : readFileSync(path);
    if (!bytes) return new Response(null,{status:404});
    return new Response(bytes,{headers:{'Content-Type':type+'; charset=utf-8','Cache-Control':'no-store'}});
  });
  sessions.add(session);
}
