import { useRef, useState } from 'react';
import { ActionMenu } from './components/Select.jsx';
import { invoke, isDesktop } from './api.js';
import { Icon, errorText } from './ui.jsx';

export function fileTarget({roomId,messageId,kind,relPath,attachmentId,versionId}) {
  return { roomId,kind,...(messageId && {messageId}),...(relPath ? {relPath} : {attachmentId}),...(versionId && {versionId}) };
}

export async function openDocument(target,notify) {
  try {
    if (target.receiptId) {
      const {roomId,messageId,receiptId} = target;
      await invoke('shell:openCreatedFile',{roomId,messageId,receiptId});
    } else await invoke('deliverables:openWith',fileTarget(target));
  }
  catch (error) { notify?.(errorText(error)); }
}

function AppIcon({ app }) {
  return app?.icon ? <img width="16" height="16" src={app.icon} alt="" /> : <Icon name="file" size={16} />;
}

// Fetch native choices only when requested, even in a large project tree.
export function ProjectFileMenu({ roomId, messageId, relPath, attachmentId, receiptId, versionId:listedVersion, notify, onQuote, triggerContent }) {
  const [menu, setMenu] = useState(null);
  const revision = useRef(0);
  if (!isDesktop) return null;
  if (receiptId) return <span className="delivery-split">
    <ActionMenu label="文件操作" triggerContent={triggerContent}>
      <button type="button" role="menuitem" onClick={async () => {
        try { await invoke('shell:revealPath',{roomId,messageId,receiptId}); }
        catch (error) { notify?.(errorText(error)); }
      }}>显示文件位置</button>
    </ActionMenu>
  </span>;
  async function load(open) {
    const id = ++revision.current;
    setMenu(null);
    if (!open) return;
    try {
      const input = fileTarget({roomId,messageId,versionId:listedVersion,kind:relPath ? 'project-file' : 'attachment',relPath,attachmentId});
      const {apps,original,versionId} = await invoke('deliverables:listOpenWithApps', input);
      if (id === revision.current) setMenu({ input:{...input,versionId}, apps, original });
    } catch { if (id === revision.current) setMenu({ error: true }); }
  }
  async function launch(action, appPath) {
    try { await invoke(action, { ...(menu?.input ?? fileTarget({roomId,messageId,versionId:listedVersion,kind:relPath ? 'project-file' : 'attachment',relPath,attachmentId})), ...(appPath && { appPath }) }); }
    catch (error) { notify?.(errorText(error)); }
  }
  return <span className="delivery-split">
    <ActionMenu label="打开方式" triggerContent={triggerContent} onOpenChange={load}>
      {!menu ? <span>正在获取打开方式…</span> : menu.error ? <span>无法读取项目文件</span> : <>
        {menu.apps.map(app => <button type="button" role="menuitem" key={app.appPath ?? 'default'}
          onClick={() => launch('deliverables:openWith', app.isDefault ? undefined : app.appPath)}>
          <AppIcon app={app}/><span>{app.name}{app.isDefault && '（默认）'}</span>
        </button>)}
        <hr/>
        {menu.original && <button type="button" role="menuitem" onClick={() => launch('deliverables:reveal')}>显示文件位置</button>}
      </>}
      <button type="button" role="menuitem" onClick={() => launch('delivery:save')}>另存为</button>
      {onQuote && <button type="button" role="menuitem" onClick={() => onQuote(menu?.input?.versionId ?? listedVersion)}>引用文件</button>}
    </ActionMenu>
  </span>;
}
