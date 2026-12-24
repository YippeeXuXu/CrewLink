import { createHotUpdater } from '../packages/runtime/hot-updater.mjs';
import { readAttachments } from './clipboard-attachments.mjs';
import { protectWindow } from './release-window.mjs';
import { desktopCapturer, app, Notification, BrowserWindow, ipcMain, safeStorage, shell, dialog, utilityProcess, net, clipboard, session } from 'electron';
import { systemPublicGet } from '../packages/runtime/capability-web.mjs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { SecretService } from './secret-service.mjs';
import { safeExternalUrl } from '../packages/shared/external-url.js';
import { IpcRouter, assertHttpsUrl, validateDevOrigin, assertTrustedSender, registerDesktopRoutes } from './ipc-router.mjs';
import { createCrewLinkRuntime } from '../packages/runtime/index.mjs';
import { createDesktopService } from './desktop-service.mjs';
import { printDeliveryPdf } from './delivery-print.mjs';
import { DocWorkerHost, sampleProcessRss } from './doc-worker-host.mjs';

import { installMeetingPermissions } from './meeting-permissions.mjs';
import { meetingCapture } from './meeting-capture.mjs';
import { resolveActiveDirectory } from './profile-routes.mjs';

import { notificationTarget } from './notification-target.mjs';

let pendingNavigation, navigate, partition;
let capture, window, workers, runtime, desktop, detachRouter, unsubscribe;
let hotUpdater, rendererReady = false, windowLoaded = false;
function confirmBoot() {
  if (rendererReady && windowLoaded) hotUpdater?.confirmBoot();
}
let quitting = false;
let shutdownComplete = false;
const rendererUrl = new URL('../dist/renderer/index.html', import.meta.url);
const preloadPath = fileURLToPath(new URL('../dist/preload.cjs', import.meta.url));
const devOrigin = !app.isPackaged && process.env.CREWLINK_DEV_ORIGIN ? validateDevOrigin(process.env.CREWLINK_DEV_ORIGIN) : undefined;
async function openExternal(value) { await shell.openExternal(assertHttpsUrl(value)); return { opened: true }; }
function createWindow() {
  if (!existsSync(preloadPath)) throw new Error('Run npm run build:renderer or npm run dev:renderer first');
  window = new BrowserWindow({
    width: 1280, height: 840, minWidth: 760, minHeight: 560, backgroundColor: '#f6f7f9', title: 'CrewLink',
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 14, y: 15 } } :
      process.platform === 'win32' ? { titleBarStyle: 'hidden', titleBarOverlay: { height: 32 } } : {}),
    webPreferences: { devTools: !app.isPackaged, ...(partition ? {partition} : {}), preload: preloadPath, contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, webviewTag: false, allowRunningInsecureContent: false },
  });
  window.webContents.setWindowOpenHandler(({ url }) => { void openExternal(url).catch(() => {}); return { action: 'deny' }; });
  const blockNavigation = (event, url) => { event.preventDefault(); void openExternal(url).catch(() => {}); };
  window.webContents.on('will-navigate', blockNavigation);
  window.webContents.on('will-redirect', blockNavigation);
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  const contents = window.webContents;
  if (app.isPackaged) protectWindow(contents, rendererUrl, releaseOpen);
  const trust = { fileUrl: devOrigin ? undefined : rendererUrl.href, devOrigin, webContentsId: contents.id };
  installMeetingPermissions(contents, trust, capture, desktopCapturer);
  const router = registerDesktopRoutes(new IpcRouter(trust), desktop);
  detachRouter = router.attach(ipcMain);
  navigate = target => {
    if (contents.isDestroyed() || contents.isLoadingMainFrame()) { pendingNavigation=target; return; }
    assertTrustedSender({ sender:contents,senderFrame:contents.mainFrame },trust);
    contents.send('crewlink:event',{type:'notification_open',target});
  };
  unsubscribe = desktop.subscribe(payload => {
    if (contents.isDestroyed()) return;
    try {
      assertTrustedSender({ sender: contents, senderFrame: contents.mainFrame }, trust);
      contents.send('crewlink:event', payload);
      const target = notificationTarget(payload);
      if (target && !window.isFocused() && runtime.audit.config.notifications && Notification.isSupported()) {
        const toast = new Notification({title:'CrewLink',body:target.cardKey?'有事项等待你确认':'员工已回复，点击查看消息'});
        toast.once('click', () => {
          if (quitting) return;
          if (!window) { pendingNavigation=target; createWindow(); }
          else { try { navigate(target); } catch { return; } }
          if (window.isMinimized()) window.restore();
          window.show(); window.focus();
        });
        toast.show();
      }
    } catch { /* Never send runtime data to a navigated or foreign frame. */ }
  });
  window.on('closed', () => { detachRouter?.(); unsubscribe?.(); detachRouter = null; unsubscribe = null; window = null; });
  void window.loadURL(devOrigin ?? rendererUrl.href).then(() => {
    if (contents.isDestroyed()) return;
    windowLoaded = true;
    confirmBoot();
  }).catch(() => app.quit());
}
app.whenReady().then(() => {
  workers = new DocWorkerHost({ utilityProcess, sampleRss: async pid => {
    try {
      const kb = app.getAppMetrics().find(metric => metric.pid === pid)?.memory?.workingSetSize;
      if (Number.isFinite(kb) && kb > 0) return kb * 1024;
    } catch { /* Electron may not have published the utility process yet. */ }
    return sampleProcessRss(pid);
  } });
  const rootDir = resolve(process.env.CREWLINK_DATA_DIR || app.getPath('userData'));
  hotUpdater = app.isPackaged ? releaseOpen.hotUpdater : createHotUpdater({
    userData:rootDir,baseVersion:app.getVersion(),baseAbi:'development',
  });
  const dataDir = resolveActiveDirectory(rootDir);
  if (dataDir !== rootDir) partition = 'persist:crewlink-'+basename(dataDir);
  const pickPackage = async (title,extension)=>{
    const picked=await dialog.showOpenDialog(window,{title,properties:['openFile'],filters:[{name:title,extensions:[extension]}]});
    return picked.canceled ? null : picked.filePaths[0] ?? null;
  };
  const secrets = new SecretService({ filePath: join(dataDir, 'secrets.json'), backend: safeStorage });
  // Chromium's network stack inherits system proxy/PAC settings for discovery, probes and Pi streams.
  const printPdf = html => printDeliveryPdf(BrowserWindow,html);
  runtime = createCrewLinkRuntime({ hotUpdater, dataDir, rootDir, printPdf, trashItem: path => shell.trashItem(path), secretService: secrets, docWorkerHost: workers,
    embeddingDir: app.isPackaged && process.resourcesPath ? join(process.resourcesPath, 'models', 'embedding') : undefined,
    publicFetch: systemPublicGet(url => session.defaultSession.resolveProxy(url)),
    fetchFn: net.fetch.bind(net) });
  capture = meetingCapture({
    workspaceStore: runtime.workspaceStore,
    dataDir, fetchFn: net.fetch.bind(net),
    bundledDir: app.isPackaged ? process.resourcesPath && join(process.resourcesPath, 'models', 'asr')
      : fileURLToPath(new URL('../.cache/bundled-asr/', import.meta.url)),
    path: process.platform==='darwin' && app.isPackaged && process.resourcesPath ?
      join(process.resourcesPath,'..','Helpers','crewlink-captions') :
      !app.isPackaged && process.platform === 'darwin' ? fileURLToPath(new URL('../dist/native/' + process.arch + '/crewlink-captions', import.meta.url)) : undefined,
    confirm: () => true,
  });
  desktop = createDesktopService({
    hotUpdater, onRendererReady() { rendererReady = true; confirmBoot(); },
    mcpFetch: net.fetch.bind(net),
    takeNotification:()=>{ const value=pendingNavigation; pendingNavigation=null; return value; },
    openExternal: url => {
    const href = safeExternalUrl(url);
    if (!href) throw new Error('ipc/invalid-external-url');
    return shell.openExternal(href);
  }, runtime, printPdf, capture, getFileIcon:(path, options) => app.getFileIcon(path, options), revealFile:path => shell.showItemInFolder(path), docWorkerHost:workers, rootDir,
    pickBackupPath:()=>pickPackage('选择公司备份','crewlink-backup'),
    pickExchangePath:()=>pickPackage('选择分享包','crewlink-pack'),
    restartForProfile(){ runtime.scheduler.dispose(); setImmediate(()=>{ if (!quitting) { app.relaunch(); app.quit(); } }); },
    writeRichClipboard: payload=>clipboard.write(payload),
    pickSavePath: async ({defaultName,extension})=>{
      const result = await dialog.showSaveDialog(window,{title:'保存文件',defaultPath:defaultName,...(extension && {filters:[{name:extension.toUpperCase(),extensions:[extension]}]})});
      return result.canceled ? null : result.filePath;
    },
    secretService: secrets, dataDir, writeClipboard: text => clipboard.writeText(text),
    readClipboardText: () => window?.isFocused() ? clipboard.readText() : '',
    readClipboardAttachments: filesOnly => window?.isFocused() ? readAttachments(clipboard, process.platform, filesOnly) : {},
    openPath: path => shell.openPath(path), pickDirectory: async ({ defaultPath }) => {
    const result = await dialog.showOpenDialog(window, { title: '选择工作区目录', ...(defaultPath ? { defaultPath } : {}), properties: ['openDirectory', 'createDirectory'] });
    return { path: result.canceled ? null : result.filePaths[0] ?? null };
  }, pickFiles: async () => {
    const result = await dialog.showOpenDialog(window, { title: '选择附件或项目文件', properties: ['openFile', 'multiSelections'] });
    return result.canceled ? [] : result.filePaths;
  }, pickSkillPath: async () => {
    const result = await dialog.showOpenDialog(window, { title: '选择 SKILL.md 或技能文件夹', properties: ['openFile', 'openDirectory'], filters: [{ name: '技能文件', extensions: ['md'] }] });
    return { path: result.canceled ? null : result.filePaths[0] ?? null };
  } });
  createWindow();
  app.on('activate', () => { if (!window && !quitting) createWindow(); });
}).catch(error => { console.error(error.message); app.quit(); });
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
// Route a process stop through the same drain as a Quit menu action.
if (process.platform !== 'win32') process.once('SIGTERM', () => { if (!quitting) app.quit(); });
app.on('before-quit', event => {
  if (shutdownComplete) return;
  event.preventDefault();
  if (quitting) return;
  quitting = true;
  detachRouter?.(); detachRouter = null;
  unsubscribe?.();
  void Promise.resolve().then(() => desktop?.close()).finally(() => runtime?.close() ?? workers?.close())
    .catch(() => { /* Shutdown must not reopen a partially closed database. */ })
    // On macOS a second quit inside the cancelled native event can leave a windowless process.
    .finally(() => setImmediate(() => {
      shutdownComplete = true;
      app.quit();
    }));
});
