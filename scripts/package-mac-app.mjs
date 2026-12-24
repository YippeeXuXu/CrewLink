import { verifyRelease } from './verify-release.mjs';
import { protect } from './protect-release.mjs';
import { harden } from './release-fuses.mjs';
import { createPackage, getRawHeader } from '@electron/asar';
import { createHash } from 'node:crypto';
import { speechModels, verifiedModels, detectSherpa } from '../packages/runtime/meeting-asr.mjs';
import { missingModelFiles } from '../packages/memory/embedding-local.js';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { lstatSync, mkdtempSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const embeddingCache = join(root, '.cache', 'bundled-embedding');
const missing = missingModelFiles(embeddingCache);
if (missing.length) throw new Error('离线向量模型文件缺失或为空：' + missing.join(', ') + '。请运行 node scripts/fetch-bundled-embedding.mjs');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const arch = process.arch;
const electronApp = join(root, 'node_modules', 'electron', 'dist', 'Electron.app');
const shouldInstall = process.argv.includes('--install');
const preview = process.argv.includes('--preview');
if (shouldInstall && preview) throw new Error('Preview builds are always separate bundles');
const displayName = preview ? 'CrewLink Preview' : 'CrewLink';
// On USB volumes without native macOS signing support, stage locally and
// preserve signed frameworks and symlinks inside a ditto archive.
const archive = process.argv.includes('--archive');
if (archive && shouldInstall) throw Error('Choose archive or install');
const output = join(root, 'dist', `mac-${arch}`);
const outDir = mkdtempSync(join(tmpdir(),'crewlink-mac-'));
process.on('exit', () => rmSync(outDir, {recursive:true,force:true}));
const appBundle = join(outDir, displayName+'.app');
const resourcesDir = join(appBundle, 'Contents', 'Resources');
const payloadDir = join(resourcesDir, 'app');
const iconPath = join(root, 'build', 'icon.icns');
const installDest = '/Applications/CrewLink.app';

if (!existsSync(electronApp)) throw new Error('Electron.app not found; run npm install first');

// Verify the native toolchain before replacing an existing bundle. Keep module
// caches in a writable build directory, separate from any other Xcode SDK.
const swiftOutput = join(root,'dist','native',arch);
const swiftCache = join(swiftOutput,'module-cache');
const compiledCaptions = join(swiftOutput,'crewlink-captions');
mkdirSync(swiftCache,{recursive:true});
execFileSync('xcrun',['swiftc','-parse-as-library','-target',(arch==='arm64'?'arm64':'x86_64')+'-apple-macosx13.0',
  '-O',join(root,'native','MeetingCapture.swift'),'-o',compiledCaptions],
  {stdio:'inherit',env:{...process.env,CLANG_MODULE_CACHE_PATH:swiftCache,SWIFT_MODULECACHE_PATH:swiftCache}});

// 1. Ensure fresh renderer & preload bundle
execFileSync('npm', ['run', 'build:renderer'], { cwd: root, stdio: 'inherit' });

// 2. Copy official Electron.app skeleton cleanly using macOS ditto (preserves symlinks/frameworks)
execFileSync('ditto', [electronApp, appBundle], { stdio: 'inherit' });

// 3. Remove default_app.asar and populate Resources/app
rmSync(join(resourcesDir, 'default_app.asar'), { force: true });
mkdirSync(payloadDir, { recursive: true });

// Write minimal production package.json
const prodPkg = {
  name: preview ? 'crewlink-preview' : pkg.name,
  productName: displayName,
  version: pkg.version,
  private: true,
  type: pkg.type,
  license: pkg.license,
  main: 'main.cjs',
  dependencies: pkg.dependencies,
};
writeFileSync(join(payloadDir, 'package.json'), JSON.stringify(prodPkg, null, 2) + '\n');

const unpacked = join(resourcesDir,'app.asar.unpacked');
await protect(payloadDir,unpacked,preview);
for (const file of ['LICENSE', 'NOTICE']) cpSync(join(root, file), join(payloadDir, file));

// 4. Copy ONLY production runtime node_modules (zero devDependencies / zero duplicate Electron!)
const rawProd = execFileSync('npm', ['ls', '--omit=dev', '--parseable', '--all'], {
  cwd: root,
  encoding: 'utf8',
  maxBuffer: 20 * 1024 * 1024,
});
const prodPaths = [...new Set(rawProd.split('\n').map(s => s.trim()).filter(Boolean))]
  .filter(p => p !== root && p.startsWith(join(root, 'node_modules') + '/'));

// Keep top-level & nested package roots cleanly without copying redundant subpaths
prodPaths.sort((a, b) => a.length - b.length);
const copied = [];
for (const absPath of prodPaths) {
  if (copied.some(parent => absPath.startsWith(parent + '/'))) continue;
  const rel = relative(root, absPath);
  const dest = join(unpacked, rel);
  mkdirSync(dirname(dest), { recursive: true });
  // Nested npm CLI links can point outside the signed bundle. Only ship the host ONNX binaries.
  const native = join(root, 'node_modules/onnxruntime-node/bin/napi-v3');
  cpSync(absPath, dest, { recursive: true, dereference: true,
    filter: path => !path.endsWith('/.bin') && (!path.startsWith(native + '/') ||
      path === join(native, 'darwin') || path.startsWith(join(native, 'darwin', arch))),
  });
  copied.push(absPath);
}

// 5. Install app icon if generated
if (existsSync(iconPath)) {
  cpSync(iconPath, join(resourcesDir, 'crewlink.icns'));
  rmSync(join(resourcesDir, 'electron.icns'), { force: true });
  rmSync(join(resourcesDir, 'icon.icns'), { force: true });
}

// 6. Rename main executable & update Info.plist cleanly via PlistBuddy
const oldExec = join(appBundle, 'Contents', 'MacOS', 'Electron');
const newExec = join(appBundle, 'Contents', 'MacOS', 'CrewLink');
if (existsSync(oldExec)) renameSync(oldExec, newExec);

const plist = join(appBundle, 'Contents', 'Info.plist');
const plistSet = (key, value) => {
  try {
    execFileSync('/usr/libexec/PlistBuddy', ['-c', `Set :${key} ${value}`, plist], { stdio: 'ignore' });
  } catch {
    execFileSync('/usr/libexec/PlistBuddy', ['-c', `Add :${key} string ${value}`, plist], { stdio: 'ignore' });
  }
};
plistSet('CFBundleDisplayName', displayName);
plistSet('CFBundleName', displayName);
plistSet('CFBundleExecutable', 'CrewLink');
plistSet('CFBundleIdentifier', preview ? 'com.crewlink.preview' : 'com.crewlink.desktop');
plistSet('CFBundleShortVersionString', pkg.version.split('-')[0]);
plistSet('CFBundleVersion', pkg.version.split('-')[0]);
plistSet('LSApplicationCategoryType', 'public.app-category.productivity');
if (existsSync(iconPath)) plistSet('CFBundleIconFile', 'crewlink.icns');

// The packaged helper is the only component allowed to request audio access.
const helpersDir=join(appBundle,'Contents','Helpers');
mkdirSync(helpersDir,{recursive:true});
const captions=join(helpersDir,'crewlink-captions');
cpSync(compiledCaptions,captions);
execFileSync('codesign',['--force','--sign','-',captions],{stdio:'inherit'});
plistSet('NSMicrophoneUsageDescription','仅在你开启会议转写时使用麦克风，不保存录音。');
plistSet('NSSpeechRecognitionUsageDescription','使用本机语音识别生成会议字幕。');
plistSet('NSScreenCaptureUsageDescription','仅接收系统声音用于会议转写，不保存屏幕画面。');

const cache = join(root, '.cache', 'bundled-asr');
if (existsSync(cache)) {
  if (!detectSherpa().addon || !await verifiedModels(cache)) throw Error('ASR assets incomplete. Run node scripts/fetch-bundled-asr.mjs and install optional dependencies.');
  const target = join(resourcesDir, 'models', 'asr');
  mkdirSync(target, { recursive:true });
  for (const { file } of speechModels) cpSync(join(cache, file), join(target, file));
  if (!await verifiedModels(target)) throw Error('Bundled ASR verification failed');
} else console.warn('No ASR cache. Building with system recognition and optional model download.');

cpSync(embeddingCache, join(resourcesDir, 'models', 'embedding'), {
  recursive: true, filter: path => !path.endsWith('.part'),
});

const archivePath = join(resourcesDir,'app.asar');
await createPackage(payloadDir,archivePath);
rmSync(payloadDir,{recursive:true,force:true});
const hash = createHash('sha256').update(getRawHeader(archivePath).headerString).digest('hex');
execFileSync('plutil',['-replace','ElectronAsarIntegrity','-json',JSON.stringify({'Resources/app.asar':{algorithm:'SHA256',hash}}),plist]);
await harden(appBundle);
verifyRelease(resourcesDir);

// 7. Install or finalize & ad-hoc codesign bundle cleanly once
if (shouldInstall) {
  rmSync(installDest, { recursive: true, force: true });
  execFileSync('ditto', [appBundle, installDest], { stdio: 'inherit' });
  rmSync(outDir, { recursive: true, force: true });
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', installDest], { stdio: 'inherit' });
  console.log(`Installed to: ${installDest}`);
} else {
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', appBundle], { stdio: 'inherit' });
  execFileSync('codesign', ['--verify','--deep','--strict',appBundle], {stdio:'inherit'});
  if (archive) {
    mkdirSync(output,{recursive:true});
    const zip = join(output, displayName + '-' + arch + '.zip');
    execFileSync('ditto',['-c','-k','--keepParent',appBundle,zip],{stdio:'inherit'});
    console.log('Built signed macOS archive:',zip);
  } else {
    const target = join(output, displayName+'.app');
    mkdirSync(output,{recursive:true});
    // Sign on a local filesystem. Mirror only this generated bundle, including symlinks.
    if (existsSync(target)) {
      if (!lstatSync(target).isDirectory()) throw Error('Expected a generated app directory');
      execFileSync('/usr/bin/rsync',['-rclp','--delete',appBundle+'/',target+'/'],{stdio:'inherit'});
    } else execFileSync('ditto',[appBundle,target],{stdio:'inherit'});
    execFileSync('codesign',['--verify','--deep','--strict',target],{stdio:'inherit'});
    console.log(`Built macOS app bundle: ${target}`);
  }
}
