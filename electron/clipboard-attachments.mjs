import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CrewLinkError } from '../packages/core/contracts/actor.mjs';

const invalid = () => new CrewLinkError('attachment/clipboard-invalid');
const maxBytes = 1024 * 1024;

export function clipboardPaths(format, bytes, platform = process.platform) {
  if (!bytes.length || bytes.length > maxBytes) throw invalid();
  const windows = format === 'text/uri-list' ? platform === 'win32' : /^(filenamew|cf_hdrop|15)$/i.test(format);
  let paths;
  switch (format.toLowerCase()) {
    case 'nsfilenamespboardtype': {
      // Apple's parser handles binary and XML property lists. Never interpolate paths into a command.
      const result = spawnSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'],
        { input: bytes, timeout: 2000, maxBuffer: maxBytes, encoding: 'utf8' });
      if (result.status !== 0) throw invalid();
      paths = JSON.parse(result.stdout);
      break;
    }
    case 'text/uri-list':
    case 'public.file-url':
      paths = bytes.toString().replace(/\0+$/, '').split(/[\r\n\0]+/).filter(value =>
        value && (format !== 'text/uri-list' || /^file:\/\//i.test(value))).map(value => {
        if (!/^file:\/\//i.test(value)) throw invalid();
        return fileURLToPath(value, { windows });
      });
      if (!paths.length && format === 'text/uri-list') return [];
      break;
    case 'cf_hdrop':
    case '15': {
      const offset = bytes.readUInt32LE(0);
      if (offset < 20 || offset >= bytes.length || !bytes.readUInt32LE(16)) throw invalid();
      bytes = bytes.subarray(offset);
      // fall through to the double-NUL terminated list of wide strings
    }
    case 'filenamew':
      if (bytes.length % 2) throw invalid();
      paths = bytes.toString('utf16le').split('\0').filter(Boolean);
      break;
    default: throw invalid();
  }
  if (!Array.isArray(paths) || !paths.length || paths.some(path => typeof path !== 'string' ||
      path.includes('\0') || !(windows ? /^[a-z]:[\\/]/i : /^\//).test(path))) throw invalid();
  return paths;
}

// Electron 45 exposes native formats as ClipboardItem types, alongside image/png.
export async function readAttachments(clipboard, platform = process.platform, filesOnly = false) {
  const items = await clipboard.read();
  const formats = platform === 'darwin' ? ['NSFilenamesPboardType', 'text/uri-list', 'public.file-url']
    : platform === 'win32' ? ['CF_HDROP', '15', 'text/uri-list', 'FileNameW'] : [];
  let malformed = false;
  for (const format of formats) {
    const paths = new Set();
    for (const item of items) {
      const type = item.types.find(value => {
        const raw = /^electron application\/osclipboard;\s*format="([^"]+)"$/i.exec(value)?.[1] ?? value;
        return raw.toLowerCase() === format.toLowerCase();
      });
      if (!type) continue;
      try {
        const blob = await item.getType(type);
        if (blob.size > maxBytes) throw invalid();
        for (const path of clipboardPaths(format, Buffer.from(await blob.arrayBuffer()), platform)) paths.add(path);
      } catch { malformed = true; }
    }
    if (paths.size) return { paths: [...paths] };
  }
  if (malformed) throw invalid();
  if (!filesOnly) {
    for (const item of items) {
      if (!item.types.includes('image/png')) continue;
      const blob = await item.getType('image/png');
      if (blob.size > 50 * 1024 * 1024) throw new CrewLinkError('file/quota-exceeded');
      return { data: Buffer.from(await blob.arrayBuffer()) };
    }
  }
  return {};
}
