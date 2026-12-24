import { execFile } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { CrewLinkError } from '../packages/core/contracts/actor.mjs';

const run = promisify(execFile);
const queryApps = `
ObjC.import('AppKit');
function run(argv) {
  const file = $.NSURL.fileURLWithPath(argv[0]);
  const workspace = $.NSWorkspace.sharedWorkspace;
  const preferred = workspace.URLForApplicationToOpenURL(file);
  const urls = workspace.URLsForApplicationsToOpenURL(file);
  const paths = [];
  for (let i = 0; i < urls.count; i++) paths.push(ObjC.unwrap(urls.objectAtIndex(i).path));
  return JSON.stringify({ preferred: ObjC.unwrap(preferred.path), paths: paths });
}`;

const icons = new Map();
async function extractIcon(appPath) {
  const bundle = await realpath(appPath);
  const plist = join(bundle, 'Contents', 'Info.plist');
  if (await realpath(plist) !== plist) return;
  for (const key of ['CFBundleIconFile', 'CFBundleIconName']) {
    const result = await run('/usr/bin/plutil', ['-extract', key, 'raw', plist], { timeout: 3000 }).catch(() => null);
    const name = result?.stdout.trim();
    if (!name || basename(name) !== name || /[\x00-\x1f]/.test(name)) continue;
    const source = join(bundle, 'Contents', 'Resources', /\.icns$/i.test(name) ? name : name + '.icns');
    if (await realpath(source).catch(() => null) !== source || !lstatSync(source).isFile()) continue;
    const dir = await mkdtemp(join(tmpdir(), 'crewlink-icon-'));
    try {
      const png = join(dir, 'app.png');
      await run('/usr/bin/sips', ['-s', 'format', 'png', '-z', '64', '64', source, '--out', png], { timeout: 5000 });
      const bytes = await readFile(png);
      if (bytes.length > 256 && bytes.readUInt32BE(16) === 64 && bytes.readUInt32BE(20) === 64)
        return 'data:image/png;base64,' + bytes.toString('base64');
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
}

export function macAppIcon(appPath) {
  if (process.platform !== 'darwin' || !installed(appPath)) return Promise.resolve();
  if (!icons.has(appPath)) icons.set(appPath, extractIcon(appPath).catch(() => undefined));
  return icons.get(appPath);
}

function installed(path) {
  try {
    if (typeof path !== 'string' || !isAbsolute(path) || !/\.app$/i.test(path)) return false;
    const stat = lstatSync(path);
    if (stat.isDirectory()) return true;
    // Apple exposes Safari as a symlink into the signed system volume.
    if (!stat.isSymbolicLink() || !path.startsWith('/Applications/')) return false;
    const target = realpathSync(path);
    return target.startsWith('/System/') && basename(target) === basename(path) && lstatSync(target).isDirectory();
  }
  catch { return false; }
}
const systemDefault = { name: '系统默认应用', isDefault: true };

// Only LaunchServices choices for this particular preview can be sent back to open -a.
export function deliveryApps({ platform = process.platform, getFileIcon, execute = run, openPath, revealFile }) {
  async function list(file) {
    if (platform !== 'darwin') return [systemDefault];
    try {
      const { stdout } = await execute('/usr/bin/osascript', ['-l', 'JavaScript', '-e', queryApps, file], { timeout: 5000, maxBuffer: 128 * 1024 });
      const { preferred, paths } = JSON.parse(stdout);
      const apps = await Promise.all([...new Set([preferred, ...paths])].filter(installed).slice(0, 32).map(async appPath => {
        let icon = await macAppIcon(appPath);
        try { icon ??= (await getFileIcon(appPath, { size: 'small' })).toDataURL(); } catch { /* Use the file glyph. */ }
        const name = basename(appPath).replace(/\.app$/i, '').replace(/^wpsoffice$/i, 'WPS Office');
        return { appPath, name, isDefault: appPath === preferred, icon };
      }));
      return apps[0]?.isDefault ? apps : [systemDefault, ...apps];
    } catch { return [systemDefault]; }
  }
  async function open(file, appPath, choices) {
    if (appPath !== undefined) {
      if (platform !== 'darwin' || !choices?.some(app => app.appPath === appPath) || !installed(appPath))
        throw new CrewLinkError('delivery/invalid-app');
      await execute('/usr/bin/open', ['-a', appPath, file], { timeout: 10000 });
    } else if (await openPath(file)) throw new CrewLinkError('file/open-failed');
    return { opened: true };
  }
  return { list, open, reveal(file) { revealFile(file); return { revealed: true }; } };
}
