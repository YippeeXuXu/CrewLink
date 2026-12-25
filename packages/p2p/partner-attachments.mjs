import { createHash, randomUUID } from 'node:crypto';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { CHAT_LIMITS } from '../shared/collaboration-limits.js';
import { isProjectReference, projectDeliveryPaths } from '../shared/delivery-reference.js';
import { MAX_FILE_BYTES } from '../runtime/file-commit-gateway.mjs';
import { CrewLinkError } from '../runtime/shared.mjs';
import { publicText } from '../runtime/partner-public.mjs';
import { request } from './partner-transport.mjs';

const chunk = 192 * 1024;
const digest = /^[a-f0-9]{64}$/;
const validSize = size => Number.isSafeInteger(size) && size >= 0 && size <= MAX_FILE_BYTES;
const deny = () => { throw new CrewLinkError('auth/file-access-denied'); };
const validName = name => typeof name === 'string' && name.length > 0 && name.length <= 255 &&
  !/[\\/:\x00-\x1f\x7f]/.test(name) && name !== '.' && name !== '..' && name === name.trim();

// Keep local IDs, paths and tool details on the sender. In particular, a path
// mentioned in prose, a local command or a read receipt is never a delivery.
export function sources(message) {
  const files = [...message.attachments];
  if (message.role === 'assistant' && message.authorPrincipalId.startsWith('local:')) {
    const delivered = new Map(), visible = new Set(projectDeliveryPaths(message.text));
    for (const step of message.process ?? []) {
      const file = step.result?.details;
      if (((step.toolName === 'create_deliverable' && file?.status === 'committed' && file.relPath?.startsWith('deliverables/')) ||
          (['write_project_file','edit_project_file'].includes(step.toolName) && visible.has(file?.relPath))) &&
          !step.isError && step.outcome !== 'failed' && isProjectReference(file?.relPath) &&
          digest.test(file.sha256) && validSize(file.size))
        delivered.set(file.relPath, { relPath:file.relPath, name:file.relPath.split('/').at(-1),
          size:file.size, sha256:file.sha256 });
    }
    files.push(...delivered.values());
  }
  return files.slice(0,CHAT_LIMITS.attachments);
}

export function manifest(message, redact) {
  return sources(message).map(file => {
    const name = redact(publicText(file.name.split(/[\\/]/).at(-1))).slice(0,255);
    return { name:validName(name) ? name : '附件',size:validSize(file.size) ? file.size : 0,
      ...(validSize(file.size) && digest.test(file.sha256) && {sha256:file.sha256}) };
  });
}

export function partnerFiles(items = [], allowed) {
  if (!Array.isArray(items) || items.length > CHAT_LIMITS.attachments) deny();
  return items.map(file => {
    if (!validName(file?.name) || !validSize(file.size) ||
        (file.sha256 !== undefined && (typeof file.sha256 !== 'string' || !digest.test(file.sha256)))) deny();
    return { id:randomUUID(), name:publicText(file.name) || '附件', size:file.size, kind:'file',
      ...(file.sha256 && {sha256:file.sha256}), transferStatus:!allowed ? 'restricted' : file.sha256 ? 'pending' : 'unavailable' };
  });
}

// Both directions use pull requests on the already authenticated connection.
// The queue survives a cursor advance and restart. No path or local attachment
// identifier is accepted from another device. One bounded buffer per transfer.
export function partnerTransfers({ runtime, actor, db, active, bridge, hostGrant, onChanged, onReady }) {
  const store = runtime.workspaceStore;
  const readers = new Map(), writers = new Map();
  db.exec(`CREATE TABLE IF NOT EXISTS partner_files (
    link TEXT, seq INTEGER, idx INTEGER, message TEXT, attachment TEXT, status TEXT,
    PRIMARY KEY(link,seq,idx));
    CREATE INDEX IF NOT EXISTS partner_file_access ON partner_files(attachment);
    CREATE INDEX IF NOT EXISTS partner_file_queue ON partner_files(link,status,seq)`);
  const save = db.prepare('INSERT OR REPLACE INTO partner_files VALUES(?,?,?,?,?,?)');
  const pending = db.prepare("SELECT * FROM partner_files WHERE link=? AND status='pending' ORDER BY seq,idx LIMIT 64");
  const find = db.prepare('SELECT * FROM partner_files WHERE link=? AND seq=? AND idx=?');
  const forget = db.prepare('DELETE FROM partner_files WHERE link=? AND seq=? AND idx=?');
  function track(link, seq, message) {
    for (const [i,file] of message.attachments.entries())
      save.run(link.id,seq,i,message.messageId,file.id,file.transferStatus ?? 'ready');
  }
  function checkInbound(link, message) {
    if (!message || message.roomId !== link.projectId) deny();
    if (link.host) {
      const cap = store.capabilities(link.projectId,message.authorPrincipalId);
      if (!cap.canChat || cap.fileGrant !== 'read_and_deliver' || !hostGrant(link).canPost) deny();
    } else if (!link.allowExternalDownload) deny();
  }
  function assertAttachmentAccess(roomId, attachmentId, shared = false) {
    if (shared) {
      const project = store.getProject(roomId);
      if (project?.joinedLinkId && !store.capabilities(roomId,actor).allowExternalDownload) deny();
      return true;
    }
    const row = db.prepare('SELECT * FROM partner_files WHERE attachment=?').get(attachmentId);
    if (!row) return;
    const message = store.getMessage(row.message);
    if (row.status !== 'ready' || message?.roomId !== roomId || message.attachments[row.idx]?.id !== attachmentId) deny();
    const link = JSON.parse(db.prepare("SELECT data FROM records WHERE id=? AND kind='link'").get(row.link)?.data ?? 'null');
    if (!link || link.revoked || (!link.host && !link.allowExternalDownload)) deny();
    if (link.host) {
      bridge.assertLink(link);
      const source = store.capabilities(roomId,message.authorPrincipalId);
      if (!source.roomIds.includes(roomId) || source.fileGrant === 'chat_only') deny();
    }
    const room = store.getProject(roomId);
    if (room?.status !== 'active' || (room.joinedLinkId && !store.capabilities(roomId,actor).allowExternalDownload)) deny();
    return true;
  }
  function policyChanged(link) {
    if (link.host) return;
    const rows = db.prepare('SELECT DISTINCT message,seq FROM partner_files WHERE link=?').all(link.id);
    for (const {message,seq} of rows) {
      const m = store.getMessage(message);
      if (!m) { db.prepare('DELETE FROM partner_files WHERE link=? AND seq=?').run(link.id,seq); continue; }
      const files = partnerFiles(m.attachments,link.allowExternalDownload);
      const result = store.replacePartnerAttachments(link.projectId,message,files,actor);
      track(link,seq,result);
    }
  }
  function checkSource(link, seq, index, sha256) {
    const grant = link.host && hostGrant(link);
    if (link.host ? !grant.allowExternalDownload : !link.canSend) deny();
    // Re-run exactly the message filter (history floor, author, audience,
    // active membership and revocation) for every requested piece.
    const item = bridge.outgoing(link,seq-1,1).items[0];
    if (item?.seq !== seq || item.files?.[index]?.sha256 !== sha256) deny();
    const message = store.messagesAfter(link.projectId,seq-1,1)[0];
    const file = sources(message)[index];
    if (!file || file.sha256 !== sha256) deny();
    return file;
  }
  async function serve(id, connection, {seq,index,sha256,offset}) {
    try {
      if (!Number.isSafeInteger(seq) || seq < 1 || !Number.isInteger(index) || index < 0 ||
          index >= CHAT_LIMITS.attachments || !Number.isSafeInteger(offset) || offset < 0 || offset % chunk ||
          typeof sha256 !== 'string' || !digest.test(sha256)) deny();
      const authorize = () => checkSource(active(id,connection),seq,index,sha256);
      const file = authorize(), roomId = active(id,connection).projectId;
      if (offset >= Math.max(1,file.size)) deny();
      if (file.transferStatus === 'pending') return {retry:true};
      if (file.transferStatus) deny();
      let job = writers.get(id);
      if (!offset) {
        if ((job && !job.data) || (!job && writers.size >= 4)) return {retry:true};
        if (job) clearTimeout(job.timer);
        job = { connection,seq,index,sha256,next:0 };
        writers.set(id,job);
        job.timer = setTimeout(() => writers.delete(id),45000);
        job.timer.unref();
        if (file.id) job.data = await runtime.attachments.partnerBytes(roomId,file.id,actor);
        else {
          const result = await runtime.fileGateway.readSharedDelivery({projectId:roomId,relPath:file.relPath,actor,authorize});
          if (result.sha256 !== sha256) deny();
          job.data = result.data;
        }
        authorize();
      }
      if (job?.connection !== connection || job.seq !== seq || job.index !== index || job.sha256 !== sha256 ||
          job.next !== offset || job.data?.length !== file.size) deny();
      const bytes = job.data.subarray(offset,offset+chunk);
      job.next += bytes.length;
      clearTimeout(job.timer);
      if (job.next >= file.size) writers.delete(id);
      else { job.timer = setTimeout(() => writers.delete(id),30000); job.timer.unref(); }
      return {data:bytes.toString('base64')};
    } catch {
      if (writers.get(id)?.connection === connection) stop(id);
      return {unavailable:true};
    }
  }
  async function pull(id, connection, row) {
    const {seq,idx:index,message,attachment} = row;
    const authorize = () => {
      const link = active(id,connection), m = store.getMessage(message);
      checkInbound(link,m);
      if (m.attachments[index]?.id !== attachment || find.get(id,seq,index)?.attachment !== attachment) deny();
      return m;
    };
    if (!store.getMessage(message)) { forget.run(id,seq,index); return; }
    const m = authorize(), file = m.attachments[index];
    const hash = createHash('sha256');
    let data, offset = 0;
    do {
      authorize();
      const result = await request(connection,{file:{seq,index,offset,sha256:file.sha256}});
      if (result.retry) return;
      if (result.unavailable) deny();
      if (typeof result.data !== 'string' || result.data.length > chunk * 4 / 3) deny();
      const bytes = Buffer.from(result.data,'base64');
      if (bytes.length !== Math.min(chunk,file.size-offset) || bytes.toString('base64') !== result.data) deny();
      data ??= Buffer.allocUnsafe(file.size);
      hash.update(bytes);
      bytes.copy(data,offset);
      offset += bytes.length;
      await yieldTurn();
    } while (offset < file.size);
    if (hash.digest('hex') !== file.sha256) deny();
    const local = await runtime.attachments.importPartner(m.roomId,file,data,actor,authorize);
    const current = authorize();
    current.attachments[index] = local;
    const updated = store.replacePartnerAttachments(m.roomId,message,current.attachments,actor);
    track({id},seq,updated);
    onChanged(m.roomId);
    if (updated.attachments.every(a => !a.transferStatus)) onReady(active(id,connection),updated);
  }
  function pump(link, connection) {
    if (!link.fileTransfer || readers.has(link.id) || readers.size >= 4 || (!link.host && !link.allowExternalDownload)) return;
    const task = (async () => {
      await yieldTurn();
      for (const row of pending.all(link.id)) {
        active(link.id,connection);
        try { await pull(link.id,connection,row); }
        catch (error) {
          const current = active(link.id,connection);
          if (!['auth/file-access-denied','file/hash-mismatch','attachment/content-changed'].includes(error.code)) continue;
          const m = store.getMessage(row.message);
          if (m?.attachments[row.idx]?.id !== row.attachment || (!current.host && !current.allowExternalDownload)) continue;
          m.attachments[row.idx].transferStatus = 'unavailable';
          const updated = store.replacePartnerAttachments(m.roomId,m.messageId,m.attachments,actor);
          track(current,row.seq,updated);
          onChanged(m.roomId);
          onReady(current,updated);
        }
      }
    })().catch(() => {}).finally(() => readers.delete(link.id));
    readers.set(link.id,task);
  }
  function stop(id) {
    clearTimeout(writers.get(id)?.timer);
    writers.delete(id);
  }
  function pause() {
    for (const id of writers.keys()) stop(id);
    return Promise.allSettled(readers.values());
  }
  return {track,serve,pump,stop,pause,policyChanged,assertAttachmentAccess};
}
