import { randomUUID } from 'node:crypto';
import { dirname, join, posix } from 'node:path';
import { lstatSync } from 'node:fs';
import { inspectRoot, sha256 } from './file-commit-gateway.mjs';
import { validateRelativeReadPath } from '../core/contracts/file-gateway.mjs';
import { columnName } from '../shared/table-position.js';
import { isProjectReference, projectDeliveryPaths } from '../shared/delivery-reference.js';
import { CrewLinkError, openDatabase, principalOf, requireOwner } from './shared.mjs';
const hidden = () => { throw new CrewLinkError('delivery/not-found'); };
const parse = (row, key = 'metadata') => row ? JSON.parse(row[key]) : null;
const statusOf = thread => thread.status ?? (thread.resolved ? 'resolved' : 'open');
// IDs also survive in comments created before structured positions were stored.
function positionOf({ id, label }) {
  let match = /^s(\d+):([A-Z]+)(\d+)$/.exec(id);
  if (match) return { sheet: label.slice(0, label.lastIndexOf(' · ')), sheetIndex: Number(match[1]) - 1,
    row: Number(match[3]), column: match[2] };
  match = /^csv:(\d+):(\d+)$/.exec(id);
  if (match) return { sheet: '表格', sheetIndex: 0, row: Number(match[1]), column: columnName(Number(match[2])) };
  match = /^t(\d+):(\d+):(\d+)$/.exec(id);
  if (match) return { tableIndex: Number(match[1]), row: Number(match[2]), column: Number(match[3]) };
  match = /^(?:p|text:)(\d+)$/.exec(id);
  if (match) return { paragraph: Number(match[1]) };
  match = /^(?:page|slide):(\d+)$/.exec(id);
  return match ? { page: Number(match[1]) } : {};
}

export class DeliveryStore {
  #db; #runtime; #actor; #visible; #unsubscribe;
  constructor({ dataDir, runtime, actor, visibleRoomMessages }) {
    this.#db = openDatabase(join(dataDir, 'delivery.sqlite'));
    this.#runtime = runtime; this.#actor = requireOwner(actor); this.#visible = visibleRoomMessages;
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS delivery_versions (
        id TEXT PRIMARY KEY, document_id TEXT NOT NULL, sha TEXT NOT NULL, data BLOB NOT NULL, metadata TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS delivery_versions_document ON delivery_versions(document_id);
      CREATE TABLE IF NOT EXISTS delivery_comments (
        id TEXT PRIMARY KEY, document_id TEXT NOT NULL, metadata TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS delivery_comments_document ON delivery_comments(document_id);
    `);
    this.#unsubscribe = runtime.fileGateway.onDelivery?.((roomId,relPath,data,edit) => {
      if (!isProjectReference(relPath)) return;
      const source = this.#source({roomId,kind:'project-file',relPath});
      this.#appendVersion(source,{ data, size:data.length, ...(edit ?? {sha256:sha256(data)}) });
    });
  }

  message({ roomId, messageId }) {
    const messages = this.#visible(roomId, messageId), source = messages.find(message => message.messageId === messageId);
    if (!source || source.roomId !== roomId) hidden();
    return source;
  }

  #source(target) {
    const { roomId, kind, attachmentId, relPath } = target;
    const workspace = this.#runtime.workspaceStore, message = target.messageId ? this.message(target) : null;
    const project = workspace.getProject(roomId);
    if (project) {
      const capability = workspace.capabilities(roomId, this.#actor);
      if (project.status !== 'active' || !capability.roomIds.includes(roomId) || capability.fileGrant === 'chat_only') hidden();
    }
    let name, reference, read, expected;
    if (kind === 'attachment') {
      const item = message?.attachments?.find(value => value.id === attachmentId);
      if (!item) hidden();
      name = item.name; reference = attachmentId;
      read = () => this.#runtime.attachments.readBytes(roomId, attachmentId, this.#actor);
    } else {
      if (!project || project.status !== 'active' || !isProjectReference(relPath)) hidden();
      if (!message) {
        if (kind !== 'project-file' || project.ownerPrincipalId !== principalOf(this.#actor)) hidden();
      } else {
        const receipt = message.process?.findLast(step =>
          ['write_project_file', 'create_deliverable','edit_project_file'].includes(step.toolName) && step.result?.details?.relPath === relPath);
        expected = receipt?.result?.details?.sha256;
        if (message.role !== 'assistant' || !message.authorPrincipalId?.startsWith('local:')) hidden();
        if (!receipt && message.projectReferences) {
          const file = message.projectReferences.find(item => item.relPath === relPath);
          if (!file || !/^[a-f0-9]{64}$/.test(file.sha256) || file.directoryHash !== sha256(project.localDir) ||
              project.joinedLinkId || project.ownerPrincipalId !== principalOf(this.#actor) ||
              project.members.some(member => /^(peer|human):/.test(member.principalId)) ||
              !workspace.capabilities(roomId,message.authorPrincipalId).fileIds.includes(roomId)) hidden();
          expected = file.sha256;
        } else if (!receipt && !projectDeliveryPaths(message.text).includes(relPath)) hidden();
      }
      const rel = validateRelativeReadPath(relPath);
      name = posix.basename(rel); reference = rel;
      const fileGateway = this.#runtime.fileGateway;
      read = (path = rel) => fileGateway.readProjectBytes({ projectId: roomId, relPath: path, actor: this.#actor });
      const visited = new Set([rel]);
      while (visited.size <= 32) {
        const next = fileGateway.getDeliverableOrigin({ projectId: roomId, relPath: reference, actor: this.#actor })?.source;
        if (!next || visited.has(next.relPath)) break;
        reference = next.relPath;
        visited.add(reference);
      }
    }
    const key = [roomId, kind, reference];
    if (kind === 'project-file') key.push(sha256(project.localDir));
    const documentId = sha256(JSON.stringify(key));
    return { documentId, roomId, name, read, expected, messageTime:message?.createdAt, path: relPath ?? '' };
  }

  #version(source, id) {
    const row = id ? this.#db.prepare('SELECT metadata FROM delivery_versions WHERE document_id=? AND id=?').get(source.documentId, id)
      : this.#db.prepare('SELECT metadata FROM delivery_versions WHERE document_id=? ORDER BY rowid DESC LIMIT 1').get(source.documentId);
    return parse(row);
  }

  #versions(source) {
    return this.#db.prepare(`SELECT id, sha AS sha256,
        json_extract(metadata, '$.name') AS name, json_extract(metadata, '$.createdAt') AS createdAt,
        json_extract(metadata, '$.number') AS number FROM delivery_versions WHERE document_id=? ORDER BY rowid DESC`).all(source.documentId);
  }

  #pathVersion(source, path) {
    return parse(this.#db.prepare(`SELECT metadata FROM delivery_versions WHERE document_id=?
      AND COALESCE(json_extract(metadata,'$.relPath'),'')=? ORDER BY rowid DESC LIMIT 1`).get(source.documentId, path));
  }

  #appendVersion(source,file) {
    const previous = this.#pathVersion(source,source.path);
    if (previous?.sha256 === file.sha256) return previous;
    const version = { id:randomUUID(), number:(this.#version(source)?.number ?? 0)+1, sha256:file.sha256,
      size:file.size, name:source.name, relPath:source.path, createdAt:Date.now(),
      ...(file.editedFrom && {editedFrom:file.editedFrom}) };
    this.#db.prepare('INSERT INTO delivery_versions VALUES(?,?,?,?,?)').run(version.id,source.documentId,version.sha256,file.data,JSON.stringify(version));
    return version;
  }

  #expectedDigest(source) {
    if (source.expected) return source.expected;
    const receipt = this.#runtime.fileGateway.projectFileHistory({projectId:source.roomId,actor:this.#actor,includeDigest:true})
      .find(row=>row.path===source.path);
    if (source.messageTime != null && receipt && (!Number.isSafeInteger(receipt.recordedAt) || receipt.recordedAt > source.messageTime))
      throw new CrewLinkError('delivery/unverified-original');
    if (receipt?.imported && !receipt.sha256) throw new CrewLinkError('delivery/unverified-original');
    return receipt?.sha256;
  }

  // Match receipts by digest, not by filename. A plain historical reference
  // without a digest is ambiguous once more than one version shares its path.
  #recorded(source, expected) {
    if (expected) return parse(this.#db.prepare("SELECT metadata FROM delivery_versions WHERE document_id=? AND sha=? AND json_extract(metadata,'$.relPath')=? ORDER BY rowid DESC LIMIT 1").get(source.documentId,expected,source.path));
    // A later first snapshot of the same path is not evidence for an earlier
    // message. Filter first so a subsequent edit cannot hide the original.
    const rows=this.#db.prepare(`SELECT metadata FROM delivery_versions WHERE document_id=?
      AND json_extract(metadata,'$.relPath')=? AND (? IS NULL OR json_extract(metadata,'$.createdAt')<=?)
      ORDER BY rowid DESC LIMIT 2`).all(source.documentId,source.path,source.messageTime ?? null,source.messageTime ?? null);
    if (rows.length > 1 || (!rows.length && source.messageTime != null))
      throw new CrewLinkError('delivery/unverified-original');
    return parse(rows[0]);
  }

  #boundVersion(target,source) {
    const version = this.#version(source,target.versionId);
    if (!version || (version.relPath ?? '') !== source.path || (source.expected && source.expected !== version.sha256)) hidden();
    if (target.kind === 'project-file' && target.messageId && !source.expected) {
      if (this.#recorded(source,this.#expectedDigest(source))?.id !== version.id) hidden();
    }
    return version;
  }

  // Search and project history must not materialize or parse a file.
  recordedVersion(target) {
    const source = this.#source(target);
    if (target.imported && !target.sha256) return;
    let version = this.#recorded(source,target.messageId ? this.#expectedDigest(source) : target.sha256);
    // Only the workbench follows in-place edits. Imports and message links
    // remain pinned. Each worker receipt proves which bytes were replaced.
    if (target.imported === false && !target.messageId && target.sha256) {
      const edits = this.#db.prepare(`SELECT metadata FROM delivery_versions WHERE document_id=?
        AND json_extract(metadata,'$.relPath')=? AND json_extract(metadata,'$.editedFrom') IS NOT NULL
        AND json_extract(metadata,'$.number')>? ORDER BY rowid`);
      for (const row of edits.iterate(source.documentId,source.path,version?.number ?? 0)) {
        const edit = parse(row);
        if (edit.editedFrom === (version?.sha256 ?? target.sha256) && edit.createdAt >= target.recordedAt) version=edit;
      }
    }
    return version && {versionId:version.id,versionNumber:version.number,
      ...(version.editedFrom && !target.messageId && {size:version.size,recordedAt:version.createdAt})};
  }

  async resolve(target) {
    const source = this.#source(target);
    let version;
    if (target.versionId) version = this.#boundVersion(target,source);
    else if (target.kind === 'attachment') version = this.#appendVersion(source,source.read());
    else {
      const expected = this.#expectedDigest(source);
      version = this.#recorded(source,expected);
      if (!version && expected) {
        const file = await source.read();
        if (file.sha256 !== expected) throw new CrewLinkError('delivery/original-changed');
        if (this.#source(target).documentId !== source.documentId) hidden();
        version = this.#appendVersion(source,file);
      }
      if (!version) throw new CrewLinkError('delivery/unverified-original');
    }
    return {versionId:version.id,versionNumber:version.number,name:version.name,sha256:version.sha256};
  }

  #commentView(thread, version, numbers, units) {
    // Derive the origin from the first immutable anchor, including pre-status records
    // and attachments that did not store a version number. Never clone a thread per revision.
    const originVersionNumber = numbers.get(thread.anchors[0].versionId);
    if (!originVersionNumber || originVersionNumber > version.number) return null;
    const status = statusOf(thread);
    let anchorIndex = thread.anchors.findLastIndex(anchor => anchor.versionId === version.id);
    const here = anchorIndex !== -1;
    if (!here && status === 'resolved' && thread.resolvedVersionId !== version.id) return null;
    if (!here) anchorIndex = thread.anchors.findLastIndex(anchor => numbers.get(anchor.versionId) <= version.number);
    const saved = thread.anchors[anchorIndex];
    saved.position ??= positionOf(saved);
    saved.versionNumber ??= numbers.get(saved.versionId);
    const anchor = units.get(saved.id);
    const offPage = !anchor && version.page && here && saved.position.row;
    return { ...thread, status, resolved: status === 'resolved', originVersionNumber, anchorIndex,
      activeAnchor: offPage || (saved.digest && anchor?.digest === saved.digest) ? saved.id : null };
  }

  #comments(source, version, versions = this.#versions(source)) {
    const numbers = new Map(versions.map(item => [item.id, item.number]));
    const units = new Map((version.units ?? []).map(unit => [unit.id, unit]));
    return this.#db.prepare('SELECT metadata FROM delivery_comments WHERE document_id=? ORDER BY rowid').all(source.documentId)
      .map((row, index) => this.#commentView({ ...parse(row), number: index + 1 }, version, numbers, units)).filter(Boolean);
  }

  // Resolve at dispatch time, including after queueing. Only the selected snapshot
  // and its visible, still-open threads belong in the employee's prompt.
  revision(target) {
    const source = this.#source(target), version = this.#boundVersion(target,source);
    if (!version) hidden();
    const comments = this.#comments(source, version).filter(thread => !thread.resolved && thread.activeAnchor).map(thread => {
      const anchor = thread.anchors[thread.anchorIndex];
      return { number: thread.number, threadId: thread.id, status: thread.status,
        location: { id: anchor.id, label: anchor.label, excerpt: anchor.excerpt, version: anchor.versionNumber,
          ...anchor.position }, assignee: thread.assignee,
        messages: thread.timeline.map(({ writer, text, createdAt }) => ({ author: writer, text, createdAt })) };
    });
    return { filePath: version.relPath || version.name, versionNumber: version.number, versionId: version.id,
      sha256: version.sha256, comments };
  }

  // Only the exact on-disk revision of a visible project delivery may reach native applications.
  async originalPath(target) {
    const source = this.#source(target);
    if (target.kind !== 'project-file') return null;
    const version = this.#boundVersion(target,source);
    if (!version?.relPath || !isProjectReference(version.relPath)) hidden();
    const project = this.#runtime.workspaceStore.getProject(source.roomId);
    if (project.joinedLinkId) return null;
    const file = await source.read(version.relPath).catch(error => {
      if (error.code?.startsWith('auth/')) throw error;
      return null;
    });
    const current = this.#runtime.workspaceStore.getProject(source.roomId);
    if (current?.status !== 'active' || current.joinedLinkId || current.localDir !== project.localDir ||
      this.#source(target).documentId !== source.documentId) hidden();
    if (version.sha256 !== file?.sha256) return null;
    const path = join(current.localDir, validateRelativeReadPath(version.relPath));
    inspectRoot(dirname(path));
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1) hidden();
    return path;
  }

  file(target) {
    const source = this.#source(target), version = this.#boundVersion(target,source);
    if (!version) hidden();
    const { data } = this.#db.prepare('SELECT data FROM delivery_versions WHERE document_id=? AND id=?').get(source.documentId, version.id);
    if (sha256(data) !== version.sha256) throw new CrewLinkError('delivery/original-changed');
    return { data, name: version.name };
  }

  close() { this.#unsubscribe?.(); this.#db.close(); }
}
