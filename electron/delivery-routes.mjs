import { deliveryFormat } from '../packages/shared/delivery-reference.js';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { constants, mkdtempSync, rmSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join } from 'node:path';
import { CrewLinkError } from '../packages/core/contracts/actor.mjs';
import { checkProjectPath } from '../packages/runtime/protected-path.mjs';
import { inspectRoot, readWorker } from '../packages/runtime/file-commit-gateway.mjs';
import { deliveryApps } from './delivery-apps.mjs';
import { DeliveryStore } from '../packages/runtime/delivery-store.mjs';
import { DELIVERY_TAGS, deliveryHTML, deliveryPrintHTML, deliveryText, parseDeliveryMarkup } from '../packages/runtime/delivery-markup.mjs';

const word = (maxLength, minLength = 1) => ({ type: 'string', maxLength, minLength });
const choice = (...values) => ({ type: 'string', enum: values });
const optional = schema => ({ ...schema, optional: true });
const object = (properties, validate) => ({ type: 'object', properties, ...(validate ? { validate } : {}) });
const ident = { ...word(256), pattern: /^[A-Za-z0-9_.:-]+$/ };
const message = { roomId: ident, messageId: ident };
const file = { roomId: ident, messageId: optional(ident), kind: choice('attachment', 'project-file'), attachmentId: optional(ident), relPath: optional(word(4096)) };
const sameTarget = item => item.kind === 'attachment' ? Boolean(item.messageId && item.attachmentId && !item.relPath) : Boolean(item.relPath && !item.attachmentId);
export const revisionSchema = object({ kind: file.kind, attachmentId: file.attachmentId, relPath: file.relPath, versionId: ident },
  item => sameTarget({ ...item, messageId: true }));
const markup = {
  type: 'array', maxItems: 16000, items: object({ tag: choice('text', ...DELIVERY_TAGS), value: optional(word(180000, 0)), close: optional({ type: 'boolean' }) },
    item => item.tag === 'text' ? Object.hasOwn(item, 'value') && !item.close : !Object.hasOwn(item, 'value') || (item.tag === 'a' && !item.close && item.value.length <= 2048)),
};
const target = { ...file, versionId:optional(ident) };
export const DELIVERY_SCHEMAS = Object.freeze({
  'delivery:resolve': object(target,sameTarget),
  'deliverables:listOpenWithApps': object(target,sameTarget),
  'deliverables:openWith': object({ ...target, appPath: optional({ ...word(4096), pattern: /^\/[^\x00-\x1f]+\.app$/i }) },sameTarget),
  'deliverables:reveal': object(target,sameTarget),
  'delivery:copy': object({ ...message, format: choice('plain', 'rich'), markup }),
  'delivery:export': object({ ...message, format: choice('docx', 'pdf'), markup }),
  'delivery:save': object(target, sameTarget),
});
export const DELIVERY_CHANNELS = Object.freeze(Object.keys(DELIVERY_SCHEMAS));

const unavailable = () => { throw new CrewLinkError('delivery/export-unavailable'); };
function saveBySelection(path, data, extension) {
  if (!isAbsolute(path)) throw new CrewLinkError('delivery/invalid-save-path');
  const parent = realpathSync(dirname(path));
  const name = basename(path);
  if (extension && extname(name).slice(1).toLowerCase() !== extension) throw new CrewLinkError('delivery/invalid-save-extension');
  const destination = checkProjectPath(join(parent, name));
  const root = inspectRoot(parent);
  const temporary = join(parent, `.crewlink-${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, data, { flag: constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode: 0o600, flush: true });
    const current = inspectRoot(parent);
    if (current.stat.dev !== root.stat.dev || current.stat.ino !== root.stat.ino) throw new CrewLinkError('delivery/invalid-save-path');
    // Use the exact location returned by the operating system's save dialog. No path is returned to the renderer.
    renameSync(temporary, destination);
  } finally {
    try { unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return name;
}

export function deliveryHandlers({ runtime, actor, dataDir, assertAttachmentAccess, docWorkerHost, visibleRoomMessages, writeRichClipboard = unavailable,
  pickSavePath = unavailable, printPdf = unavailable, getFileIcon, openPath = unavailable, revealFile = unavailable }) {
  const apps = deliveryApps({ getFileIcon, openPath, revealFile });
  const copies = new Set();
  function nativeCopy(name, data) {
    const folder = mkdtempSync(join(tmpdir(),'crewlink-document-'));
    copies.add(folder);
    const path = join(folder,name);
    writeFileSync(path,data,{flag:'wx',mode:0o600});
    return path;
  }
  function checkDownload({ roomId, attachmentId }) {
    if (attachmentId) assertAttachmentAccess?.(roomId,attachmentId);
    const workspace = runtime.workspaceStore;
    const project = workspace.getProject(roomId);
    if (project && (actor.kind !== 'local-owner' || project.joinedLinkId) &&
        !workspace.capabilities(roomId, actor).allowExternalDownload) throw new CrewLinkError('auth/file-access-denied');
  }
  const store = new DeliveryStore({ runtime, actor, dataDir, visibleRoomMessages });
  function openAsText(name) {
    if (!deliveryFormat(name) || /[\\/:\x00-\x1f]/.test(name)) throw new CrewLinkError('file/open-failed');
    // Some systems associate script extensions with interpreters. Hand those
    // files to a text editor without changing the source or the Save As name.
    return /\.(?:cmd|bat|ps1|sh|bash|zsh|py|rb|pl|lua|php)$/i.test(name) ||
      (process.platform === 'win32' && /\.(?:[cm]?js|[jt]sx)$/i.test(name));
  }
  async function openCreatedFile(input) {
    // A local write has no delivery snapshot. Recheck the live receipt after
    // the no-link worker read, immediately before handing off to the OS.
    checkDownload(input);
    store.message(input);
    const {path,sha256,rootIdentity} = runtime.engine.localFileForOpen(input,actor);
    const name = basename(path), asText = openAsText(name);
    const file = await readWorker({root:dirname(path),rootIdentity},'read',{relPath:name},{})
      .catch(() => { throw new CrewLinkError('delivery/file-unavailable'); });
    if (file.sha256 !== sha256) throw new CrewLinkError('delivery/original-changed');
    checkDownload(input);
    store.message(input);
    runtime.engine.localFileForOpen(input,actor);
    try { return await apps.open(asText ? nativeCopy(name+'.txt',file.data) : path); }
    catch { throw new CrewLinkError('file/open-failed'); }
  }
  async function nativeFile(input,action) {
    checkDownload(input);
    const version = await store.resolve(input);
    const selected = { ...input, versionId:version.versionId };
    const original = await store.originalPath(selected);
    checkDownload(input);
    if (action === 'reveal') {
      if (!original) throw new CrewLinkError('delivery/original-changed');
      return apps.reveal(original);
    }
    const name = version.name;
    const asText = openAsText(name);
    let path = asText ? null : original;
    if (!path) {
      const { data } = store.file(selected);
      path = nativeCopy(asText ? name+'.txt' : name, data);
    }
    if (action === 'list') {
      try { return { apps:await apps.list(path), original:Boolean(original), versionId:version.versionId }; }
      finally {
        if (path !== original) {
          rmSync(dirname(path),{recursive:true,force:true});
          copies.delete(dirname(path));
        }
      }
    }
    const choices = input.appPath ? await apps.list(path) : undefined;
    if (choices) {
      checkDownload(input);
      if (original && await store.originalPath(selected) !== original) throw new CrewLinkError('delivery/original-changed');
      store.file(selected);
    }
    try { return await apps.open(path,input.appPath,choices); }
    catch (error) {
      if (error instanceof CrewLinkError) throw error;
      throw new CrewLinkError('file/open-failed');
    }
  }
  const handlers = {
    'shell:openCreatedFile': openCreatedFile,
    'delivery:resolve': async input => { checkDownload(input); return store.resolve(input); },
    'deliverables:listOpenWithApps': input => nativeFile(input,'list'),
    'deliverables:openWith': input => nativeFile(input,'open'),
    'deliverables:reveal': input => nativeFile(input,'reveal'),
    'delivery:copy': async input => {
      store.message(input);
      const markup = parseDeliveryMarkup(input.markup);
      const text = deliveryText(markup).trim();
      if (!text) throw new CrewLinkError('delivery/empty-message');
      await writeRichClipboard({ text, ...(input.format === 'rich' ? { html: deliveryHTML(markup) } : {}) });
      return { copied: true };
    },
    'delivery:export': async input => {
      checkDownload(input);
      store.message(input);
      const markup = parseDeliveryMarkup(input.markup);
      if (!deliveryText(markup).trim()) throw new CrewLinkError('delivery/empty-message');
      const defaultName = `消息-${input.messageId.slice(0, 8)}.${input.format}`;
      const path = await pickSavePath({ defaultName, extension: input.format });
      if (!path) return { cancelled: true };
      store.message(input);
      let data;
      if (input.format === 'docx') {
        if (!docWorkerHost) throw new CrewLinkError('doc/worker-unavailable');
        ({ data } = await docWorkerHost.parse({ kind: 'write-message-docx', data: Buffer.from(JSON.stringify(input.markup)) }));
      } else data = await printPdf(deliveryPrintHTML(deliveryHTML(markup)));
      checkDownload(input);
      store.message(input);
      return { cancelled: false, name: saveBySelection(path, data, input.format) };
    },
    'delivery:save': async input => {
      checkDownload(input);
      const { name,versionId } = await store.resolve(input);
      const extension = /^[a-z0-9]{1,12}$/i.test(extname(name).slice(1)) ? extname(name).slice(1).toLowerCase() : '';
      const path = await pickSavePath({ defaultName: name, extension });
      if (!path) return { cancelled: true };
      checkDownload(input);
      const { data } = store.file({...input,versionId});
      return { cancelled: false, name: saveBySelection(path, data, extension) };
    },
  };
  return { handlers, revision: input => store.revision(input),
    openMarkdown(data) { return apps.open(nativeCopy('长文本.md', data)); },
    recordedVersion(input) {
      try { return store.recordedVersion(input); }
      catch (error) {
        if (error.code === 'delivery/unverified-original') return;
        throw error;
      }
    },
    close() {
    store.close();
    for (const folder of copies) {
      try { rmSync(folder,{recursive:true,force:true}); } catch { /* Native app may still hold the copy. */ }
    }
  } };
}
