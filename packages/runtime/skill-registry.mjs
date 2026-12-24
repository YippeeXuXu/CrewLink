import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { isRetiredSkill } from '../company-core/builtin-templates.js';
import { openDatabase, requireOwner, transaction, id, CrewLinkError } from './shared.mjs';

export const BUILTIN_SETUP_SKILL_ID = 'crewlink-setup';
export const MAX_SKILL_BYTES = 256 * 1024;
export const importedSkillContent = ({name,description,body}) =>
  `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n${body}`;
export const STEWARD_SKILL_ID = 'company-steward';
const curatedIds = new Set([
  'tech-spec', 'tech-synthesis', 'tech-ux-copy', 'tech-handoff', 'tech-debug',
  'tech-vitals', 'tech-api', 'tech-migration', 'tech-profile', 'tech-validate',
  'tech-charts', 'biz-objection', 'review-contract', 'org-raci', 'reconciliation',
  'cs-triage', 'cs-escalation', 'cs-value-review', 'org-vendor', 'growth-random-test',
  'tech-adr', 'humanizer-zh', 'diagram-design', 'work-preflight',
]);
export const BUILTIN_SKILL_IDS = Object.freeze([BUILTIN_SETUP_SKILL_ID, STEWARD_SKILL_ID, ...curatedIds]);
// Only these reviewed files ship in the application. Never follow a Markdown
// link or interpret a model-supplied path as a local file name.
export const BUILTIN_SKILL_RESOURCES = Object.freeze({
  'work-preflight': Object.freeze([
    '01-alignment', '02-agent-dispatch', '03-pstack-methods', '04-terms-index', '05-reporting',
    'terms/business-assets', 'terms/business-finance', 'terms/business-hr', 'terms/business-marketing',
    'terms/business-strategy-ops', 'terms/creative-media', 'terms/lauren-12', 'terms/legal-compliance',
    'terms/life-everyday', 'terms/life-health', 'terms/life-learning-writing', 'terms/product-research',
    'terms/software-agent', 'terms/software-architecture', 'terms/software-product-ui', 'terms/software-quality',
  ].map(name => 'references/' + name + '.md')),
});
export function bundledReference(id, resource) {
  if (!Object.hasOwn(BUILTIN_SKILL_RESOURCES, id) || !BUILTIN_SKILL_RESOURCES[id].includes(resource))
    throw new CrewLinkError('skill/not-found');
  const file = fileURLToPath(new URL(`../../skills/${id}/${resource}`, import.meta.url));
  rejectSymlinks(file);
  const entry = lstatSync(file);
  if (!entry.isFile() || entry.size > MAX_SKILL_BYTES) throw new CrewLinkError('skill/unsafe-path');
  return file;
}
function decode(data, internal = false) {
  // Older databases may contain employee assignments, sharing flags and local paths.
  const { id, name, description, content, source, enabled, customized, createdAt, updatedAt, syncRoot, syncedAt } = JSON.parse(data);
  return { id, name, description, content, source, enabled, ...(source === 'builtin' && { customized }), createdAt, updatedAt,
    ...(source === 'synced' && { syncedAt: syncedAt ?? updatedAt, ...(internal && { syncRoot }) }) };
}
export const managementContent = content => /company[-_]steward|crewlink[-_]setup|crewlink_(?:plan_team|propose_team_setup|get_setup_status|create_|update_|batch_update_|delete_|save_|remove_|revoke_)|(?:本机|本地|软件|系统|模型供应商|联结).{0,12}(?:管理|配置|权限)|供应商.{0,12}(?:配置|权限)|管理员权限|api[ _-]?key|gateway[ _-]?key|(?:密钥|私钥)/i.test(content);
function rejectSymlinks(path) {
  for (let current = path; dirname(current) !== current; current = dirname(current)) {
    if (!lstatSync(current).isSymbolicLink()) continue;
    // macOS exposes its system temporary roots through these fixed aliases.
    if (process.platform === 'darwin' && ['/tmp', '/var'].includes(current) && realpathSync(current) === `/private${current}`) continue;
    throw new CrewLinkError('skill/unsafe-path');
  }
}

function readLocalSkill(path) {
  if (typeof path !== 'string' || !path || path.includes('\0') || path.split(/[\\/]/).includes('..')) throw new CrewLinkError('skill/unsafe-path');
  const selected = resolve(path.startsWith('~/') ? join(homedir(), path.slice(2)) : path), entry = lstatSync(selected);
  rejectSymlinks(selected);
  const file = entry.isDirectory() ? join(realpathSync(selected), 'SKILL.md') : selected;
  if (basename(file) !== 'SKILL.md' || !lstatSync(file).isFile()) throw new CrewLinkError('skill/unsafe-path');
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let content;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new CrewLinkError('skill/unsafe-path');
    if (stat.size > MAX_SKILL_BYTES) throw new CrewLinkError('skill/content-too-large');
    const buffer = Buffer.alloc(MAX_SKILL_BYTES + 1);
    let size = 0, count;
    while (size < buffer.length && (count = readSync(fd, buffer, size, buffer.length - size, size)) > 0) size += count;
    if (size > MAX_SKILL_BYTES) throw new CrewLinkError('skill/content-too-large');
    content = buffer.subarray(0, size).toString('utf8');
  } finally { closeSync(fd); }
  return { content, file: realpathSync(file) };
}

const pathDigest = path => createHash('sha256').update(path).digest('hex').slice(0, 40);
const syncedId = file => 'synced-' + pathDigest(file);

// Advertise only relative names from the skill's own support trees, never
// resolve linked resources or read their contents on behalf of a model.
function localResources(directory) {
  if (!directory) return {};
  const resources = [], folders = ['references', 'scripts', 'assets', 'examples', 'templates'];
  let visited = 0;
  while (folders.length && resources.length < 32 && visited++ < 128) {
    const folder = folders.shift(), absolute = join(directory,folder);
    try {
      rejectSymlinks(absolute);
      const entries = readdirSync(absolute, {withFileTypes:true}).sort((a,b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (entry.name.startsWith('.') || /[\\\x00-\x1f]/.test(entry.name) || entry.name === '__pycache__') continue;
        const path = folder + '/' + entry.name;
        if (entry.isDirectory()) folders.push(path);
        if (entry.isFile()) resources.push(path);
        if (resources.length === 32) return { resources, resourcesTruncated:true };
      }
    } catch { /* An absent, linked or unreadable resource never hides the guide. */ }
  }
  return resources.length ? { resources, ...(folders.length && { resourcesTruncated:true }) } : {};
}

export function parseSkillContent(content) {
  if (typeof content !== 'string' || Buffer.byteLength(content, 'utf8') > MAX_SKILL_BYTES) throw new CrewLinkError('skill/content-too-large');
  const match = content.replace(/^\uFEFF/, '').match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) throw new CrewLinkError('skill/frontmatter-required');
  const fields = {}, lines = match[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim() || lines[i].trimStart().startsWith('#')) continue;
    const field = lines[i].match(/^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/);
    if (!field) throw new CrewLinkError('skill/invalid-frontmatter');
    const [, key, raw] = field;
    if (Object.hasOwn(fields, key)) throw new CrewLinkError('skill/invalid-frontmatter');
    if (!['name', 'description'].includes(key)) {
      fields[key] = null;
      while (i + 1 < lines.length && (/^\s/.test(lines[i + 1]) || !lines[i + 1].trim() || /^-\s/.test(lines[i + 1]))) i++;
      continue;
    }
    let value = raw.trim();
    if (/^[>|][-+]?$/.test(value)) {
      const folded = value.startsWith('>'), block = [];
      while (i + 1 < lines.length && (/^\s/.test(lines[i + 1]) || !lines[i + 1].trim())) block.push(lines[++i].trim());
      value = block.join(folded ? ' ' : '\n').trim();
    } else if (value.startsWith('"')) {
      try { value = JSON.parse(value); } catch { throw new CrewLinkError('skill/invalid-frontmatter'); }
    } else if (value.startsWith("'")) {
      if (!value.endsWith("'")) throw new CrewLinkError('skill/invalid-frontmatter');
      value = value.slice(1, -1).replaceAll("''", "'");
    } else {
      if (/^[&*!{\[]/.test(value)) throw new CrewLinkError('skill/invalid-frontmatter');
      value = value.replace(/\s+#.*$/, '').trim();
    }
    fields[key] = value;
  }
  if (typeof fields.name !== 'string' || !fields.name.trim() || fields.name.length > 120
    || typeof fields.description !== 'string' || !fields.description.trim() || fields.description.length > 2000) throw new CrewLinkError('skill/invalid-frontmatter');
  return { name: fields.name.trim(), description: fields.description.trim() };
}

export class SkillRegistry {
  #defaults = new Map();
  #version; #catalog;
  #localFolders = new Map();
  #db; #localSkillDirs; #homeDir;
  constructor(filename = ':memory:', { localSkillDirs, homeDir = homedir() } = {}) {
    this.#homeDir = homeDir; this.#localSkillDirs = localSkillDirs;
    this.#db = openDatabase(filename);
    this.#db.exec('CREATE TABLE IF NOT EXISTS skills (id TEXT PRIMARY KEY, data TEXT NOT NULL)');
    // Local writes include in-memory transactions. Exchange imports and
    // other connections advance data_version instead.
    this.#version = this.#db.prepare('SELECT total_changes() AS writes, data_version AS version FROM pragma_data_version');
    const now = Date.now();
    for (const key of BUILTIN_SKILL_IDS) {
      const existing = this.#get(key);
      const bundled = readFileSync(new URL(`../../skills/${key}/SKILL.md`, import.meta.url), 'utf8');
      this.#defaults.set(key, bundled);
      // A pre-upgrade local skill with the same key is an edit, never an untouched default.
      const local = curatedIds.has(key) && existing && existing.source !== 'builtin';
      const content = existing?.customized || local ? existing.content : bundled;
      this.#put({ id: key, ...parseSkillContent(content), content, source: 'builtin', customized: content !== bundled,
        enabled: existing?.enabled ?? true,
        createdAt: existing?.createdAt ?? now, updatedAt: existing?.content === content ? existing.updatedAt : now });
    }
    this.syncLocalSkillDirs({}, { kind: 'local-owner', callerId: 'owner' });
  }
  // Leave old local edits intact on disk. Exclude them before decoding, including
  // early releases that stored the office guide as a custom row.
  #get(key, internal = false) {
    if (isRetiredSkill(key)) return null;
    const row = this.#db.prepare('SELECT data FROM skills WHERE id=?').get(id(key));
    return row ? decode(row.data, internal) : null;
  }
  #rows() {
    return this.#db.prepare('SELECT id,data FROM skills ORDER BY rowid').all()
      .filter(row => !isRetiredSkill(row.id)).map(row => decode(row.data));
  }
  #put(row) { this.#db.prepare('INSERT INTO skills(id,data) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data WHERE skills.data<>excluded.data').run(row.id, JSON.stringify(row)); return row; }
  list(actor) { requireOwner(actor); return this.#rows(); }
  get(key, actor) { requireOwner(actor); return this.#get(key); }
  save(input, actor) {
    requireOwner(actor);
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Invalid skill');
    const key = input.id === undefined ? randomUUID() : id(input.id), old = this.#get(key, true);
    if (isRetiredSkill(key) || (BUILTIN_SKILL_IDS.includes(key) && !old)) throw new CrewLinkError('skill/reserved-name');
    if (old?.source === 'synced' && ['content', 'name', 'description'].some(field => Object.hasOwn(input, field)))
      throw new CrewLinkError('skill/synced-readonly', '本机同步技能的名称、简介和正文由源文件管理，请修改源文件后重新同步。');
    if (input.source !== undefined && input.source !== (old?.source ?? 'custom')) throw new CrewLinkError('skill/immutable-source');
    if (input.name !== undefined && input.name !== old?.name) throw new CrewLinkError('skill/invalid-frontmatter');
    const content = input.content ?? old?.content, meta = parseSkillContent(content);
    if (old?.source !== 'builtin' && /^(?:crewlink[-_]setup|company[-_]steward)$/i.test(meta.name)) throw new CrewLinkError('skill/reserved-name');
    const enabled = input.enabled ?? old?.enabled ?? true;
    if (typeof enabled !== 'boolean') throw new TypeError('Invalid skill flags');
    if (old?.source === 'synced') {
      this.#put({ ...old, enabled, updatedAt:Date.now() });
      return this.#get(key);
    }
    return this.#put({ id: key, ...meta, content, source: old?.source ?? 'custom', enabled,
      ...(old?.source === 'builtin' && { customized: content !== this.#defaults.get(key) }),
      createdAt: old?.createdAt ?? Date.now(), updatedAt: Date.now() });
  }
  restoreDefault(key, actor) {
    requireOwner(actor);
    if (!this.#defaults.has(key)) throw new CrewLinkError('skill/not-found');
    return this.save({ id: key, content: this.#defaults.get(key) }, actor);
  }
  delete(key, actor) {
    requireOwner(actor); const row = this.#get(key);
    if (!row) throw new CrewLinkError('skill/not-found');
    if (row.source === 'builtin' || key === BUILTIN_SETUP_SKILL_ID) throw new CrewLinkError('skill/builtin-readonly');
    this.#localFolders.delete(key);
    this.#db.prepare('DELETE FROM skills WHERE id=?').run(key); return { id: key, deleted: true };
  }
  restoreImported({id:key,content},actor) {
    requireOwner(actor);
    if(this.#get(id(key))) throw new CrewLinkError('skill/reserved-name');
    const row=this.save({id:key,content,enabled:false},actor);
    return this.#put({...row,source:'imported'});
  }
  importFromPath(path, actor) {
    requireOwner(actor);
    const { content } = readLocalSkill(path);
    const row = this.save({ content }, actor);
    return this.#put({ ...row, source: 'imported' });
  }
  syncLocalSkillDirs({ dirs } = {}, actor) {
    requireOwner(actor);
    const defaults = ['.agents/skills','.claude/skills','.codex/skills','.config/magpie/library/skills'].map(path => join(this.#homeDir,path));
    const roots = dirs ?? this.#localSkillDirs ?? [...defaults,...(process.env.CREWLINK_EXTRA_SKILL_DIRS ?? '').split(delimiter).filter(Boolean)];
    if (!Array.isArray(roots) || roots.length > 32) throw new CrewLinkError('skill/unsafe-path');
    const result = { synced: 0, added: 0, updated: 0, removed: 0, skipped: 0 };
    const complete = new Set(), safeRoots = new Map(), seen = new Set(), scanned = new Map(), invalid = new Set();
    let partial = false;
    for (const path of new Set(roots)) {
      try {
        if (typeof path !== 'string' || path.includes('\0') || path.split(/[\\/]/).includes('..') || !(isAbsolute(path) || path.startsWith('~/'))) throw new CrewLinkError('skill/unsafe-path');
        const root = resolve(path.startsWith('~/') ? join(this.#homeDir, path.slice(2)) : path);
        rejectSymlinks(root);
        if (!lstatSync(root).isDirectory()) throw new CrewLinkError('skill/unsafe-path');
        safeRoots.set(realpathSync(root), pathDigest(root));
        complete.add(pathDigest(root));
      } catch {
        // A missing root may be an unmounted volume, even when its parent is readable.
        partial = true;
        result.skipped++;
      }
    }
    // Shared installers may link a whole guide into the owner's home.
    const linkRoots = [...safeRoots.keys()];
    if (dirs === undefined && this.#localSkillDirs === undefined) linkRoots.push(realpathSync(this.#homeDir));
    const inside = (root, path) => { const rel = relative(root, path); return rel === '' || (!rel.split(/[\\/]/).includes('..') && !isAbsolute(rel)); };
    let visited = 0;
    const scan = (directory, syncRoot, depth = 0) => {
      let guide;
      try {
        if (++visited > 4096) throw new CrewLinkError('skill/scan-incomplete');
        rejectSymlinks(directory);
        const entries = readdirSync(directory, {withFileTypes:true}).sort((a,b) => a.name.localeCompare(b.name));
        if (entries.some(entry => entry.name === 'SKILL.md')) {
          guide = join(directory,'SKILL.md');
          const { content, file } = readLocalSkill(directory);
          if (seen.has(file)) return;
          seen.add(file);
          const meta = parseSkillContent(content);
          if (/^(?:crewlink[-_]setup|company[-_]steward)$/i.test(meta.name)) throw new CrewLinkError('skill/reserved-name');
          if (scanned.has(meta.name)) { result.skipped++; return; }
          scanned.set(meta.name, {id:syncedId(file), ...meta, content, syncRoot, directory:dirname(file)});
          return;
        }
        for (const entry of entries) {
          if (visited >= 4096) throw new CrewLinkError('skill/scan-incomplete');
          if (entry.isSymbolicLink()) {
            try {
              const target = realpathSync(join(directory, entry.name));
              if (!linkRoots.some(root => inside(root, target)) || !lstatSync(target).isDirectory() || !lstatSync(join(target, 'SKILL.md')).isFile()) throw new CrewLinkError('skill/unsafe-path');
              scan(target, syncRoot, depth + 1);
            } catch (error) {
              if (!['ENOENT','skill/unsafe-path'].includes(error.code)) { complete.delete(syncRoot); partial = true; }
              result.skipped++;
            }
          } else if (entry.isDirectory() && depth < 3) scan(join(directory, entry.name), syncRoot, depth + 1);
        }
      } catch (error) {
        // A malformed guide is still present. Other directories may have been deleted.
        partial = true;
        if (guide && error.code?.startsWith('skill/')) invalid.add(syncedId(guide));
        else complete.delete(syncRoot);
        result.skipped++;
      }
    };
    for (const [root, syncRoot] of safeRoots) scan(root, syncRoot);
    // Keep custom scans scoped. Older installations have no root fingerprints,
    // so only a complete scan of the configured library can retire legacy rows.
    const fresh = new Set([...scanned.values()].map(row => row.id));
    const folders = new Map(this.#localFolders);
    transaction(this.#db, () => {
      const previous = this.#db.prepare("SELECT data FROM skills WHERE json_extract(data,'$.source')='synced'").all()
        .map(row => decode(row.data,true));
      const stale = [], unavailable = new Set();
      for (const row of previous) {
        if (fresh.has(row.id)) continue;
        const fullyScanned = row.syncRoot ? complete.has(row.syncRoot) : dirs === undefined && roots.length > 0 && !partial;
        if (fullyScanned && !invalid.has(row.id)) stale.push(row);
        else unavailable.add(row.name);
      }
      const replaced = new Map(stale.map(row => [row.name,row]));
      for (const {directory,...row} of scanned.values()) {
        // A lower-priority copy must not bypass the owner's disabled switch
        // when the original location was unavailable or outside this scan.
        if (unavailable.has(row.name)) { result.skipped++; continue; }
        const old = this.#get(row.id,true);
        if (old && old.source !== 'synced') { result.skipped++; continue; }
        const prior = old ?? replaced.get(row.name);
        const changed = old?.content !== row.content, now = Date.now();
        this.#put({ ...row, source:'synced', enabled:prior?.enabled ?? true, createdAt:prior?.createdAt ?? now,
          updatedAt:changed ? now : old.updatedAt, syncedAt:changed ? now : old.syncedAt });
        folders.set(row.id,directory);
        result.synced++;
        if (!old) result.added++;
        else if (changed) result.updated++;
      }
      const remove = this.#db.prepare('DELETE FROM skills WHERE id=?');
      for (const row of stale) {
        remove.run(row.id);
        folders.delete(row.id);
        result.removed++;
      }
    });
    this.#localFolders = folders;
    return result;
  }
  readSkill(key, {external = false, resource} = {}) {
    const skills = this.catalog({external});
    let target = skills.find(row => row.id === key);
    // A disabled builtin must not silently resolve to a synced namesake.
    if (!target && !BUILTIN_SKILL_IDS.includes(key)) {
      const named = skills.filter(row => row.name === key);
      if (named.length === 1) target = named[0];
    }
    const skill = target && this.getEnabled(target.id,{external});
    if (!skill) throw new CrewLinkError('skill/not-found');
    const {id,name,description,content} = skill;
    // getEnabled has already denied external use of customized guides. Internal
    // edits can still refer to the original, immutable set of bundled documents.
    const resources = skill.source === 'builtin' && Object.hasOwn(BUILTIN_SKILL_RESOURCES,id) && BUILTIN_SKILL_RESOURCES[id];
    if (resource !== undefined) {
      if (!resources || !resources.includes(resource)) throw new CrewLinkError('skill/not-found');
      try {
        const content = readFileSync(bundledReference(id, resource), 'utf8');
        if (!content) throw new CrewLinkError('skill/not-found');
        return {id,name,resource,content};
      } catch { throw new CrewLinkError('skill/not-found'); }
    }
    return {id,name,description,content, ...(resources && {resources}),
      ...(!external && skill.source === 'synced' && localResources(this.#localFolders.get(id)))};
  }
  // Exchange imports still need to commit skills and templates atomically.
  #withWorkspace(workspaceDb, operation) {
    const file = this.#db.prepare('PRAGMA database_list').get().file;
    if (!file) return transaction(this.#db, () => transaction(workspaceDb, () => operation(this.#db, 'skills')));
    workspaceDb.prepare('ATTACH DATABASE ? AS team_registry').run(file);
    try { return transaction(workspaceDb, () => operation(workspaceDb, 'team_registry.skills')); }
    finally { workspaceDb.exec('DETACH DATABASE team_registry'); }
  }
  importExchange(workspaceDb, skills, insertTemplates, actor) {
    requireOwner(actor);
    return this.#withWorkspace(workspaceDb, (db, table) => {
      const insert = db.prepare(`INSERT INTO ${table}(id,data) VALUES(?,?)`);
      for (const { name, description, body } of skills) {
        const content = importedSkillContent({name,description,body});
        const meta = parseSkillContent(content);
        if (meta.name !== name || meta.description !== description.trim() || managementContent(content)) {
          throw new CrewLinkError('exchange/sensitive');
        }
        const now = Date.now(), key = randomUUID();
        const row = { id: key, ...meta, content, source: 'imported', enabled: false,
          createdAt: now, updatedAt: now };
        insert.run(key, JSON.stringify(row));
      }
      return insertTemplates();
    });
  }
  #externalSkill(row) {
    return row?.source === 'builtin' && curatedIds.has(row.id) && row.content === this.#defaults.get(row.id);
  }
  catalog({ external = false } = {}) {
    const { writes, version } = this.#version.get();
    if (this.#catalog?.writes !== writes || this.#catalog.version !== version) {
      const enabled = this.#rows().filter(row => row.enabled);
      const describe = ({ id, name, description }) => Object.freeze({ id, name, description });
      this.#catalog = { writes, version, rows: Object.freeze(enabled.map(describe)),
        external: Object.freeze(enabled.filter(row => this.#externalSkill(row)).map(describe)) };
    }
    return external ? this.#catalog.external : this.#catalog.rows;
  }
  getEnabled(key, { external = false } = {}) {
    const row = this.#get(key);
    return row?.enabled && (!external || this.#externalSkill(row)) ? row : null;
  }
  close() { this.#db.close(); }
}
