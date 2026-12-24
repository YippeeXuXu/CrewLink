// Offline cross-build on macOS. Arguments: packaged Preview Resources/app, isolated build directory.
// Prepare the latter with npm ci --os=win32 --cpu=x64 --omit=dev --ignore-scripts, a verified/
// Electron release ZIP and, for the optional installer, electron-builder's extracted NSIS tool.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';

const root = fileURLToPath(new URL('../', import.meta.url));
const [source, work] = process.argv.slice(2, 4).map(arg => resolve(arg));
assert(source && work, 'Expected Preview Resources/app and isolated Windows build directory');
const json = filename => JSON.parse(readFileSync(filename, 'utf8'));
const pkg = json(join(source, 'package.json'));
const project = json(join(root, 'package.json'));
const name = 'CrewLink Preview';
assert.equal(pkg.name, 'crewlink-preview');
assert.equal(pkg.productName, name);
assert.equal(pkg.main, 'electron/preview-main.mjs');
assert.equal(pkg.version, project.version);
assert.deepEqual(pkg.dependencies, project.dependencies);
const binary = 'electron-v' + project.devDependencies.electron + '-win32-x64.zip';
const electron = join(work, 'verified', binary);
const expected = json(join(root, 'node_modules/electron/checksums.json'))[binary];
assert.equal(createHash('sha256').update(readFileSync(electron)).digest('hex'), expected);
const modules = join(work, 'node_modules');
assert(!existsSync(join(modules, 'electron')), 'Use production-only dependencies');
const output = join(work, 'release');
mkdirSync(output, { recursive: true });
const stage = mkdtempSync(join(work, 'stage-'));
const dir = join(stage, name);
const app = join(dir, 'resources/app');
const prefix = 'CrewLink-' + pkg.version + '-win-x64';

function verifyMachine(filename, machine) {
  const data = readFileSync(filename);
  assert.equal(data.toString('ascii', 0, 2), 'MZ');
  const pe = data.readUInt32LE(60);
  assert.equal(data.readUInt32LE(pe), 0x4550);
  assert.equal(data.readUInt16LE(pe + 4), machine, filename);
  return data;
}

try {
  execFileSync('unzip', ['-q', electron, '-d', dir]);
  renameSync(join(dir, 'electron.exe'), join(dir, name + '.exe'));
  rmSync(join(dir, 'resources/default_app.asar'), { force: true });
  for (const item of ['package.json', 'LICENSE', 'NOTICE', 'catalog', 'dist', 'electron', 'packages', 'server', 'skills']) {
    cpSync(join(source, item), join(app, item), { recursive: true });
  }
  cpSync(modules, join(app, 'node_modules'), {
    recursive: true,
    filter: file => !['.bin', '.package-lock.json', '.DS_Store'].includes(basename(file)) &&
      (basename(dirname(file)) !== 'prebuilds' || basename(file) === 'win32-x64'),
  });
  cpSync(join(root, 'build/icon.ico'), join(dir, 'crewlink.ico'));
  for (const path of [pkg.main, 'electron/main.mjs', 'server/client.mjs', 'dist/renderer/index.html',
    'dist/preload.cjs', 'skills/crewlink-setup/SKILL.md', ...Object.keys(pkg.dependencies).map(id => 'node_modules/' + id + '/package.json')]) {
    assert(existsSync(join(app, path)), path);
  }
  const entries = readdirSync(dir, { recursive: true, withFileTypes: true });
  const files = [], dirs = [];
  for (const entry of entries) {
    assert(entry.isFile() || entry.isDirectory());
    assert(!/[<>:"\\|?*\x00-\x1f]|[. ]$/.test(entry.name), entry.name);
    const path = join(entry.parentPath, entry.name).slice(dir.length + 1);
    (entry.isDirectory() ? dirs : files).push(path);
  }
  const natives = files.filter(file => file.endsWith('.node'));
  assert(natives.some(file => file.endsWith('iroh.win32-x64-msvc.node')));
  for (const file of [name + '.exe', ...natives]) verifyMachine(join(dir, file), 0x8664);
  const archive = prefix + '.zip';
  execFileSync('zip', ['-q1r', archive, name], { cwd: stage });
  execFileSync('unzip', ['-tqq', archive], { cwd: stage });
  const stored = new Set(execFileSync('unzip', ['-Z1', archive], { cwd: stage, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).split('\n'));
  for (const path of files) assert(stored.has(name + '/' + path), path);
  renameSync(join(stage, archive), join(output, archive));
  console.log(archive, files.length, 'files including', natives.length, 'x64 native modules. ZIP CRC OK');
  if (process.argv.includes('--nsis')) {
    const nsis = join(work, 'nsis');
    const installer = prefix + '-Setup.exe';
    const remove = (items, command) => items.map(path =>
      command + ' "$INSTDIR\\' + path.replaceAll('/', '\\').replaceAll('$', '$$$$') + '"').join('\n');
    writeFileSync(join(stage, 'preview.nsi'), String.raw`Unicode true
!include "MUI2.nsh"
!include "x64.nsh"
Name "CrewLink Preview"
OutFile "${installer}"
RequestExecutionLevel user
InstallDir "$LOCALAPPDATA\Programs\CrewLink Preview"
SetCompressor zlib
CRCCheck force
!define MUI_ICON "CrewLink Preview/crewlink.ico"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_LICENSE "CrewLink Preview/resources/app/LICENSE"
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

Function .onInit
  @{IfNot} @{RunningX64}
    MessageBox MB_ICONSTOP "请使用 64 位 Windows。"
    Abort
  @{EndIf}
  StrCpy $INSTDIR "$LOCALAPPDATA\Programs\CrewLink Preview"
  IfFileExists "$INSTDIR\*.*" 0 +3
    MessageBox MB_ICONSTOP "预览版目录已存在。请先卸载旧预览版，卸载将保留公司数据。"
    Abort
FunctionEnd

Section
  SetOutPath "$INSTDIR"
  File /r "CrewLink Preview/*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortcut "$SMPROGRAMS\CrewLink Preview.lnk" "$INSTDIR\CrewLink Preview.exe" "" "$INSTDIR\crewlink.ico"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\CrewLinkPreview" "DisplayName" "CrewLink Preview"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\CrewLinkPreview" "DisplayVersion" "${pkg.version}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\CrewLinkPreview" "DisplayIcon" "$INSTDIR\crewlink.ico"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\CrewLinkPreview" "UninstallString" '"$INSTDIR\Uninstall.exe"'
SectionEnd

Section "Uninstall"
  ClearErrors
  Delete "$INSTDIR\CrewLink Preview.exe"
  IfErrors 0 +3
    MessageBox MB_ICONSTOP "请先退出 CrewLink Preview，再重新卸载。"
    Abort
  Delete "$SMPROGRAMS\CrewLink Preview.lnk"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\CrewLinkPreview"
${remove(files.filter(file => file !== name + '.exe'), 'Delete')}
${remove(dirs.sort((a, b) => b.length - a.length), 'RMDir')}
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd
`.replaceAll('@{', '$' + '{'));
    execFileSync(join(nsis, 'mac/makensis'), ['-V2', '-INPUTCHARSET', 'UTF8', 'preview.nsi'],
      { cwd: stage, env: { ...process.env, NSISDIR: nsis }, stdio: 'inherit' });
    const data = verifyMachine(join(stage, installer), 0x14c); // NSIS uses a 32-bit bootstrap for the x64 payload.
    assert(data.includes(Buffer.from('NullsoftInst')));
    assert.equal(crc32(data.subarray(512, -4)), data.readUInt32LE(data.length - 4));
    renameSync(join(stage, installer), join(output, installer));
    console.log(installer, 'NSIS CRC OK');
  }
} finally {
  rmSync(stage, { recursive: true, force: true });
}
