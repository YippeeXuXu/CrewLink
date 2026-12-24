import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { checkProjectPath } from '../packages/runtime/protected-path.mjs';
import { CrewLinkError, requireOwner } from '../packages/runtime/shared.mjs';
import { MAX_PACK_BYTES, exportParts, encodePack, importPlan, parsePack, selectPack } from '../packages/runtime/exchange.mjs';

const samples = [
  { id: 'rehearsal', title: '汇报陪练', detail: '1 个岗位 · 练习开场和现场问答' },
  { id: 'decisions', title: '决议与提议分栏', detail: '1 项技能 · 从会议记录中整理决议' },
  { id: 'event-review', title: '活动复盘小组', detail: '2 个岗位、1 项技能 · 复盘效果并核对到场率' },
];
const object = (properties, validate) => ({ type: 'object', properties, ...(validate && { validate }) });
const ids = maxItems => ({ type: 'array', maxItems, items: { type: 'string', minLength: 1, maxLength: 256, pattern: /^[a-z0-9_.:-]+$/i },
  validate: values => new Set(values).size === values.length });
export const EXCHANGE_SCHEMAS = Object.freeze({
  'exchange:catalog': object({}),
  'exchange:preview': object({
    sample: { type: 'string', enum: samples.map(item => item.id), optional: true },
    text: { type: 'string', minLength: 1, maxLength: MAX_PACK_BYTES, optional: true },
  }, value => Object.keys(value).length <= 1),
  'exchange:export': object({ templateKeys: ids(Number.MAX_SAFE_INTEGER), skillIds: ids(Number.MAX_SAFE_INTEGER) },
    input => Boolean(input.templateKeys.length || input.skillIds.length)),
  'exchange:decide': object({
    reviewId: { type: 'string', minLength: 36, maxLength: 36, pattern: /^[a-f0-9-]+$/ },
    accept: { type: 'boolean' },
  }),
});

const fail = code => { throw new CrewLinkError('exchange/' + code); };
const extension = 'crewlink-pack';
function checkedPath(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || extname(path).toLowerCase() !== '.' + extension) fail('file');
  return checkProjectPath(join(realpathSync(dirname(path)), basename(path)));
}
function savePackage(path, pack) {
  let destination, fd;
  try {
    destination = checkedPath(path);
    fd = openSync(destination, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    writeFileSync(fd, encodePack(pack));
    fsyncSync(fd);
    return {destination,stat:fstatSync(fd)};
  } catch (error) {
    if (fd !== undefined) {
      try {
        const opened = fstatSync(fd), current = lstatSync(destination);
        if (opened.dev === current.dev && opened.ino === current.ino) unlinkSync(destination);
      } catch { /* The new file may already have been removed. */ }
    }
    fail(error.code === 'EEXIST' ? 'exists' : 'file');
  } finally { if (fd !== undefined) closeSync(fd); }
}
function readPackage(path) {
  let fd;
  try {
    fd = openSync(checkedPath(path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile()) fail('file');
    if (stat.size > MAX_PACK_BYTES) fail('too-large');
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < buffer.length) {
      const n = readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (!n) fail('file');
      offset += n;
    }
    if (fstatSync(fd).size !== offset) fail('file');
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch (error) {
    if (error instanceof CrewLinkError) throw error;
    fail('file');
  } finally { if (fd !== undefined) closeSync(fd); }
}

export function exchangeHandlers({ runtime, actor, pickSavePath, pickExchangePath, publicValue = value => value }) {
  requireOwner(actor);
  let pending, generation = 0;
  function checkSecrets(pack) {
    if (!isDeepStrictEqual(publicValue(pack), pack)) fail('sensitive');
  }
  function stage(direction, pack, original = pack) {
    checkSecrets(original);
    const review = { reviewId: randomUUID(), direction, pack,
      originalNames: { templates: original.templates.map(item => item.name), skills: original.skills.map(item => item.name) } };
    if (direction==='export') review.partBytes=exportParts(pack).map(part=>Buffer.byteLength(encodePack(part)));
    checkSecrets(review);
    pending = { review, expires: Date.now() + 15 * 60_000 };
    return structuredClone(review);
  }
  return {
    'exchange:catalog': () => structuredClone(samples),
    'exchange:preview': async ({ sample, text }) => {
      pending = null;
      const sequence = ++generation;
      if (sample !== undefined) {
        const entry = samples.find(item => item.id === sample);
        if (!entry || text !== undefined) fail('invalid');
        text = readPackage(fileURLToPath(new URL('../catalog/' + entry.id + '.' + extension, import.meta.url)));
      } else if (text === undefined) {
        const path = await pickExchangePath();
        if (sequence !== generation) fail('expired');
        if (!path) return { cancelled: true };
        text = readPackage(path);
      }
      const original = parsePack(text);
      return stage('import', importPlan(original, runtime, actor), original);
    },
    'exchange:export': input => {
      pending = null;
      generation++;
      return stage('export', selectPack(input, runtime, actor));
    },
    'exchange:decide': async ({ reviewId, accept }) => {
      if (!pending || pending.review.reviewId !== reviewId) fail('expired');
      const { review, expires } = pending;
      pending = null;
      if (accept !== true) return { cancelled: true };
      if (Date.now() >= expires) fail('expired');
      const { direction, pack } = review;
      checkSecrets(pack);
      if (direction === 'import') {
        // An intervening import or local edit must never silently change a reviewed name.
        if (!isDeepStrictEqual(importPlan(pack, runtime, actor), pack)) fail('expired');
        return runtime.workspaceStore.importExchange(pack, runtime.skillRegistry, actor);
      }
      const path = await pickSavePath({ defaultName: 'CrewLink-分享包.' + extension, extension });
      if (!path) return { cancelled: true };
      checkSecrets(pack);
      const parts=exportParts(pack),saved=[];
      const base=path.slice(0,-extname(path).length);
      try {
        for (const [index,part] of parts.entries()) {
          saved.push(savePackage(index ? base+'-'+(index+1)+'.'+extension : path,part));
        }
      } catch (error) {
        for (const {destination,stat} of saved) {
          try {
            const current=lstatSync(destination);
            if (stat.dev===current.dev && stat.ino===current.ino) unlinkSync(destination);
          } catch { /* Already removed or replaced outside the app. */ }
        }
        throw error;
      }
      return { saved: true, ...(parts.length>1 && {files:parts.length}) };
    },
  };
}
