// Bundled only into the base's protected main.jsc. The ASAR preload, require root and workers never move.
const { app } = require('electron');
const { resolve } = require('node:path');
const { createHotUpdater } = require('../packages/runtime/hot-updater.mjs');

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  let restarting = false;
  const hotUpdater = createHotUpdater({
    userData:resolve(process.env.CREWLINK_DATA_DIR || app.getPath('userData')),
    baseVersion:app.getVersion(), baseAbi:BASE_ABI, publicKey:UPDATE_PUBLIC_KEY,
    relaunch() {
      if (restarting) return;
      restarting = true;
      setImmediate(() => { app.relaunch(); app.quit(); });
    },
  });
  const files = hotUpdater.beginBoot();
  if (!files) {
    releaseOpen.hotUpdater = hotUpdater;
    require('./main.mjs');
  } else {
    try {
      const { key, length } = JSON.parse(files.get('payload.json'));
      if (!Number.isSafeInteger(length) || length <= 0 || length > 32*1024*1024) throw Error('Invalid cache');
      const open = name => {
        if (!files.has(name)) throw Error('Missing update asset');
        return releaseOpen(name,files.get(name),key);
      };
      open.hotUpdater = hotUpdater;
      open.renderer = name => files.get(name);
      const entry = releaseCache(open('main.jsc'),length);
      entry(require,releaseRoot,releaseApp,open,releaseImport);
    } catch {
      // Do not run another main in a partially initialized process. The next launch sees pendingBoot.
      console.error('增量版本启动失败，下次启动将自动回退');
      app.exit(1);
    }
  }
}
