import { CrewLinkError } from '../packages/core/contracts/actor.mjs';

export async function printDeliveryPdf(BrowserWindow, html) {
  if (typeof html !== 'string' || Buffer.byteLength(html) > 2 * 1024 * 1024) throw new CrewLinkError('delivery/export-too-large');
  const printWindow = new BrowserWindow({
    show: false,
    webPreferences: {
      devTools: false, javascript: false, contextIsolation: true, nodeIntegration: false,
      sandbox: true, webSecurity: true, webviewTag: false, allowRunningInsecureContent: false,
    },
  });
  const { webContents } = printWindow;
  webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  webContents.on('will-navigate', event => event.preventDefault());
  webContents.on('will-redirect', event => event.preventDefault());
  try {
    await printWindow.loadURL(`data:text/html;base64,${Buffer.from(html, 'utf8').toString('base64')}`);
    return await webContents.printToPDF({ pageSize: 'A4', preferCSSPageSize: true, printBackground: true });
  } catch {
    throw new CrewLinkError('delivery/export-failed');
  } finally {
    if (!printWindow.isDestroyed()) printWindow.destroy();
  }
}
