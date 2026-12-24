import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { CrewLinkError, requireOwner } from './shared.mjs';
import { WorkspaceStore } from './workspace-store.mjs';
import { KnowledgeStore } from './knowledge-store.mjs';

const ORIGINAL = 'default';
export const PROFILE_ID = /^(?:default|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/;
const fail = code => { throw new CrewLinkError('profile/' + code); };
const validName = name => typeof name === 'string' && name.trim() && name.length <= 120 && !/[\x00-\x1f\x7f]/.test(name);
const indexPath = root => join(root, 'profiles.json');

function catalog(root, defaultName) {
  let fd;
  try {
    fd = openSync(indexPath(root), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    // A legacy installation needs no write or move until a second space is created.
    if (error.code !== 'ENOENT') fail('unavailable');
    return { version: 1, active: ORIGINAL, profiles: [{ id: ORIGINAL, name: validName(defaultName) ? defaultName : '原公司' }] };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 1024 * 1024) fail('unavailable');
    const value = JSON.parse(readFileSync(fd, 'utf8'));
    if (value?.version !== 1 || !Array.isArray(value.profiles) || value.profiles[0]?.id !== ORIGINAL ||
        value.profiles.some(item => !validName(item?.name) || typeof item.id !== 'string' || !PROFILE_ID.test(item.id)) ||
        new Set(value.profiles.map(item => item.id)).size !== value.profiles.length ||
        !value.profiles.some(item => item.id === value.active)) fail('unavailable');
    return value;
  } catch { fail('unavailable'); }
  finally { closeSync(fd); }
}

function persist(root, value) {
  const temp = join(root, '.' + randomUUID() + '.tmp');
  const json = JSON.stringify(value);
  if (Buffer.byteLength(json) > 1024 * 1024) fail('limit');
  try {
    writeFileSync(temp, json, { flag: 'wx', flush: true, mode: 0o600 });
    renameSync(temp, indexPath(root));
  } finally {
    try { unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

function directory(root, id) {
  if (!PROFILE_ID.test(id)) fail('unavailable');
  const path = id === ORIGINAL ? root : join(root, 'profiles', id);
  try {
    if (id !== ORIGINAL && (!lstatSync(join(root, 'profiles')).isDirectory() || !lstatSync(path).isDirectory())) fail('unavailable');
    if (!lstatSync(join(path, 'workspace.sqlite')).isFile()) fail('unavailable');
  } catch { fail('unavailable'); }
  return path;
}

export function resolveActiveDirectory(rootDir) {
  const root = resolve(rootDir);
  const { active, profiles } = catalog(root);
  return profiles.length === 1 && active === ORIGINAL ? root : directory(root, active);
}

export function profileSpaces({ rootDir, dataDir, runtime, actor }) {
  requireOwner(actor);
  const root = resolve(rootDir), current = resolve(dataDir);
  const read = () => {
    const value = catalog(root, runtime.workspaceStore.getCompany()?.name);
    if (directory(root, value.active) !== current) fail('changed');
    return value;
  };
  function list() {
    const { profiles, active } = read();
    return profiles.map(({ id, name }) => ({ id, name, current: active === id }));
  }
  function rename(id, name) {
    const value = read();
    const item = value.profiles.find(profile => profile.id === id);
    if (!item) fail('unavailable');
    if (!validName(name)) fail('name');
    name = name.trim();
    if (value.profiles.some(other => other.id !== id && other.name.trim() === name)) fail('duplicate');
    item.name = name;
    persist(root, value);
    return { id, name };
  }
  function create(name, importInto) {
    const value = read();
    if (!validName(name)) fail('name');
    name = name.trim();
    if (value.profiles.some(item => item.name.trim() === name)) fail('duplicate');
    const parent = join(root, 'profiles');
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    if (!lstatSync(parent).isDirectory()) fail('unavailable');
    const id = randomUUID(), path = join(parent, id);
    mkdirSync(path, { mode: 0o700 });
    try {
      // No other space is discoverable by scanning folders. Publish only after all databases close successfully.
      if (importInto) importInto(path);
      else {
        const store = new WorkspaceStore(join(path, 'workspace.sqlite'));
        try {
          store.initialize(actor);
          store.updateCompany({ name }, actor);
          const knowledge = new KnowledgeStore({ dataDir: path, workspaceStore: store });
          try { knowledge.initialize(actor); } finally { knowledge.close(); }
        } finally { store.close(); }
      }
      directory(root, id);
      value.profiles.push({ id, name });
      persist(root, value);
      return { id, name };
    } catch (error) {
      rmSync(path, { recursive: true, force: true });
      throw error;
    }
  }
  async function switchTo(id, restart) {
    const value = read();
    if (id === value.active || !value.profiles.some(item => item.id === id) || typeof restart !== 'function') fail('unavailable');
    directory(root, id);
    persist(root, { ...value, active: id });
    try { await restart(); }
    catch { persist(root, value); fail('restart'); }
    return { restarting: true };
  }
  return { list, create, rename, switchTo };
}
