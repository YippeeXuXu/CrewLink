// Runs under the target Electron's V8 with a temporary profile and an offscreen window substitute.
const { EventEmitter } = require('node:events');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const Module = require('node:module');
const [entry,baseVersion,expected,mode] = process.argv.slice(2);
const state = () => JSON.parse(readFileSync(join(process.env.CREWLINK_DATA_DIR,'updates/state.json')));
const handlers = new Map();
const app = Object.assign(new EventEmitter(),{
  isPackaged:true, getVersion:() => baseVersion, requestSingleInstanceLock:() => true,
  whenReady:() => Promise.resolve(), exit:code => process.exit(code), quit:() => process.exit(2),
});
class BrowserWindow extends EventEmitter {
  constructor({webPreferences}) {
    super();
    assert.ok(webPreferences.contextIsolation && webPreferences.sandbox && !webPreferences.nodeIntegration);
    this.webContents = Object.assign(new EventEmitter(),{id:1,mainFrame:{parent:null},isDestroyed:() => false,
      setWindowOpenHandler(){},send(){},session:{setPermissionRequestHandler(){},setPermissionCheckHandler(){},
        setDisplayMediaRequestHandler(){},protocol:{handle(_,fn){this.read=fn;}}}});
  }
  async loadURL(url) {
    const sender = this.webContents;
    sender.mainFrame.url = url;
    const call = name => handlers.get('crewlink:'+name)({sender,senderFrame:sender.mainFrame},{});
    assert.equal((await call('update:status')).runningVersion,expected);
    const read = path => sender.session.protocol.read({url:new URL(path,url).href});
    const html = await read(url).text();
    const script = html.match(/src="([^"]+\.js)"/)[1];
    assert.ok((await read(script).text()).length > 1000);
    assert.equal(read('../../main.jsc').status,404);
    if (expected !== baseVersion) assert.equal(state().pendingBoot.version,expected);
    if (mode === 'crash') process.exit(73);
    const data = await call('runtime:bootstrap');
    assert.ok(data.employees.some(employee => employee.id === 'steward'));
    setImmediate(() => {
      assert.ok(!state().pendingBoot);
      process.exit(0);
    });
  }
}
const electron = {app,BrowserWindow,ipcMain:{handle:(k,v) => handlers.set(k,v)},utilityProcess:{},
  net:{fetch:globalThis.fetch},session:{defaultSession:{}},safeStorage:{isEncryptionAvailable:()=>false}};
const load = Module._load;
Module._load = function(name,...args) { return name === 'electron' ? electron : load.call(this,name,...args); };
setTimeout(() => process.exit(3),20000);
require(entry);
