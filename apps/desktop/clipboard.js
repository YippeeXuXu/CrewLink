export async function copyText(text, clipboard = globalThis.navigator?.clipboard, bridge = globalThis.window?.crewlink) {
  if (typeof text !== 'string' || new TextEncoder().encode(text).byteLength > 1024 * 1024) throw new TypeError('clipboard/invalid-text');
  if (bridge?.invoke) {
    try { await bridge.invoke('clipboard:writeText', { text }); return; }
    catch (error) { if (!clipboard?.writeText) throw error; }
  }
  if (!clipboard?.writeText) throw new Error('clipboard/unavailable');
  await clipboard.writeText(text);
}
