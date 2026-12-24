import { isProjectReference, deliveryFormat } from '../../packages/shared/delivery-reference.js';

export function messageReferences(files, employees, projects = []) {
  const entries = new Map();
  function add(label, target) {
    entries.set(label, entries.has(label) ? null : target);
  }
  for (const {path, type} of files) {
    if (type === 'directory' || !isProjectReference(path)) continue;
    const name = path.split('/').at(-1);
    const target = {kind:'project-file', relPath:path, name};
    add(path,target);
    if (name !== path) add(name,target);
  }
  for (const person of employees) if (person.name) add('@'+person.name,{employeeId:person.id});
  for (const project of projects) {
    if (project.status === 'active' && project.name) add(project.name, { projectId: project.id });
  }
  return referenceMatcher(entries);
}

// Resolve aliases within one message. A same-name file elsewhere in the room
// must neither steal a click nor make this message's own receipt ambiguous.
export function messageFileReferences(message, paths, attachments, external) {
  const entries = new Map();
  function add(label, target) {
    if (label) entries.set(label, entries.has(label) ? null : target);
  }
  for (const target of attachments) add(target.name, target);
  const source = {roomId:message.roomId, messageId:message.messageId};
  const files = [];
  function file(target,path) {
    files.push({target,path});
    add(target.name,target);
    if (!isProjectReference(path) || path.split('/').at(-1) !== target.name) return;
    const aliases = new Set([path]);
    if (target.relPath && path.startsWith('deliverables/')) aliases.add(path.slice('deliverables/'.length));
    for (const label of aliases) {
      if (label !== target.name) add(label,target);
      add('./'+label,target);
      if (label.includes('/')) add(label.replaceAll('/','\\'),target);
    }
  }
  if (message.messageId && message.role === 'assistant' && message.authorPrincipalId?.startsWith('local:')) {
    for (const step of external ? [] : message.process ?? []) {
      const receipt = step.fileReceipt;
      if (step.toolName !== 'write_local_file' || step.isError || (step.outcome && step.outcome !== 'succeeded') ||
          !receipt?.id || !deliveryFormat(receipt.name) || /[\\/]/.test(receipt.name)) continue;
      file({...source,kind:'local-file',receiptId:receipt.id,name:receipt.name},receipt.relPath);
    }
    for (const relPath of paths) {
      if (!isProjectReference(relPath)) continue;
      file({...source,kind:'project-file',relPath,name:relPath.split('/').at(-1)},relPath);
    }
  }
  for (const {target,path} of files) {
    if (!entries.get(target.name) && path) target.name = path;
  }
  return referenceMatcher(entries);
}

function referenceMatcher(entries) {
  // A prefix tree avoids building a regular expression from untrusted filenames.
  const root = new Map();
  for (const [label, target] of entries) {
    if (!target) continue;
    let node = root;
    for (let i=0; i<label.length; i++) {
      if (!node.has(label[i])) node.set(label[i],new Map());
      node = node.get(label[i]);
    }
    node.target = target;
  }
  return (text, start) => {
    if (!root.has(text[start]) || /[\w@./\\-]/.test(text[start-1] ?? '')) return;
    let node = root, match;
    for (let i=start; i<text.length; i++) {
      node = node.get(text[i]);
      if (!node) break;
      if (node.target && !/[\w/\\-]/.test(text[i+1] ?? '') && !/^\.\w/.test(text.slice(i+1,i+3))) {
        match = {target:node.target, label:text.slice(start,i+1)};
      }
    }
    return match;
  };
}
