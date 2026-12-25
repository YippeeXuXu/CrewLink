import { publicMember, publicMessage, publicText, isPublicHistory } from './partner-public.mjs';
import { DEFAULT_TRANSCRIPTION, transcriptionConfig, transcriptionEndpoint } from '../shared/meeting-transcription.js';
import { HISTORY_SCOPES, historyFields } from '../shared/history-scope.js';
import { canPost, canAssign, DEFAULT_EXTERNAL_ACCESS } from '../shared/external-grants.js';
import { CHAT_LIMITS, COORDINATION_MODES, DEFAULT_COORDINATION_MODE } from '../shared/collaboration-limits.js';
import { SchedulerStore } from './scheduler-store.mjs';
import { employeePolicy, projectPolicy, limitEmployeePolicy, migratePermission, normalizeExternalGrant, patchExternalGrant } from './permission-policy.mjs';
import { migrateProjectPolicy } from '../shared/employee-permissions.js';
import { recommendModel } from './team-setup.mjs';
import { planEmployeeBatch } from './employee-batch.mjs';
import { validatePack } from './exchange.mjs';
import { checkProjectPath } from './protected-path.mjs';
import { normalizeProvider, normalizeProviderAccount, REASONING_EFFORTS, alignReasoningEffort, isLoopbackUrl } from './provider-registry.mjs';
import { pickRandomEnglishName } from '../shared/english-names.js';
import { isAvatarImage } from '../shared/avatar-image.js';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { accessSync, constants, statSync, mkdirSync, mkdtempSync, rmdirSync, realpathSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, normalize, join, dirname, basename } from 'node:path';
import { BUILTIN_TEMPLATES } from '../company-core/builtin-templates.js';
import { ProjectFileAuthSerializer } from '../core/contracts/file-gateway.mjs';
import { filterVisibleItems } from '../core/contracts/policy.mjs';
import { visibilityScopeOf } from '../memory/recall-pure.js';
import { assertExplicitCaller, requireOwner, principalOf, openDatabase, transaction, id, FILE_TOOLS, CrewLinkError } from './shared.mjs';

export const AVATAR_TONES = Object.freeze(['indigo', 'emerald', 'amber', 'rose', 'violet', 'cyan', 'slate', 'coral']);
function avatarFields(input, fallback = 'partner') {
  const avatarPreset = input.avatarPreset ?? fallback, avatarTone = input.avatarTone ?? 'indigo';
  if (typeof avatarPreset !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(avatarPreset) || !AVATAR_TONES.includes(avatarTone)) throw new TypeError('Invalid avatar');
  if (input.avatarImage !== undefined && !isAvatarImage(input.avatarImage)) throw new TypeError('Invalid avatar image');
  return { avatarPreset, avatarTone, ...(input.avatarImage === undefined ? {} : { avatarImage: input.avatarImage }) };
}
// Project only current fields when reading old SQLite JSON. Obsolete controls
// stay inert on disk and never reach tools, the renderer or a subsequent save.
function fieldsOf(row, fields) {
  return Object.fromEntries(fields.split(' ').filter(key => Object.hasOwn(row, key)).map(key => [key, row[key]]));
}
function cleanEmployee(row, companyMode) {
  if (!row) return null;
  const employee = fieldsOf(row, 'id name role persona templateKey templateDetached modelTier status tools avatarPreset avatarTone avatarImage providerAccountId modelId providerConfig reasoningEffort');
  return { tools: [], status: 'active', ...employee, ...migratePermission(row, companyMode), role: employee.role?.trim() || '综合事务协作', ...avatarFields(employee, employee.id === 'steward' ? 'steward' : 'engineer'), providerAccountId: employee.providerAccountId ?? null, modelId: employee.modelId ?? null, reasoningEffort: employee.reasoningEffort ?? 'inherit' };
}
// Resolve existing ancestors once at configuration time, including macOS /tmp and /var.
export function canonicalProjectPath(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || /^[\\]{2}|^\/\//.test(path)) throw new TypeError('Absolute project path required');
  let parent = normalize(path); const missing = [];
  while (!existsSync(parent)) { const next = dirname(parent); if (next === parent) break; missing.unshift(basename(parent)); parent = next; }
  return join(realpathSync(parent), ...missing);
}
const scopes = ['room_public', 'file_read_required', 'owner_only'];
const attachmentText = rows => rows.map(a => `${a.name}\n${a.text ?? ''}\n${a.ocrText ?? ''}`).join('\n');
export const DEFAULT_NETWORK_CONFIG = Object.freeze({ mode: 'p2p_only', customDomainUrl: '', customRelayUrl: '', allowBrowserGuestFallback: false });
export function normalizeNetworkConfig(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !Object.hasOwn(DEFAULT_NETWORK_CONFIG, key))) throw new TypeError('Invalid network configuration');
  const row = { ...DEFAULT_NETWORK_CONFIG, ...input };
  if (!['p2p_only', 'domain_preferred'].includes(row.mode) || typeof row.allowBrowserGuestFallback !== 'boolean') throw new TypeError('Invalid network configuration');
  for (const key of ['customDomainUrl', 'customRelayUrl']) {
    const value = row[key];
    if (typeof value !== 'string' || value.length > 2048 || value !== value.trim()) throw new TypeError('Invalid network URL');
    if (!value) continue;
    let url;
    try { url = new URL(value); } catch { throw new TypeError('Invalid network URL'); }
    const protocols = key === 'customDomainUrl' ? ['https:'] : ['http:', 'https:', 'wss:'];
    if (!protocols.includes(url.protocol) || !value.startsWith(`${url.protocol}//`) || !url.hostname || url.username || url.password || url.search || url.hash || /[\x00-\x20\\]/.test(value)) throw new TypeError('Invalid network URL');
    row[key] = url.toString().replace(/\/+$/, '');
  }
  return row;
}
export class WorkspaceStore {
  #db; serializer; #dataRoot; #projectArea; #projectsRoot;
  #directoryBindings = new Map();
  #linkRevocations = new Set();
  onLinkRevoked(listener) {
    this.#linkRevocations.add(listener);
    return () => this.#linkRevocations.delete(listener);
  }
  async #afterRevocation(result) {
    // Never wait for a network close inside a project authorization transaction.
    await Promise.all([...this.#linkRevocations].map(listener => listener()));
    return result;
  }
  #lookups = new Map();
  directoryBinding(key) { return this.#directoryBindings.get(key); }
  canBindPath(path) {
    if(!this.#dataRoot) return true;
    const target=normalize(path).normalize('NFC').toLowerCase().replaceAll('\\','/').replace(/\/$/,'');
    const root=this.#dataRoot, area=this.#projectArea;
    if (target===area || target.startsWith(area+'/')) return true;
    return !(target===root || target.startsWith(root+'/') || root.startsWith(target+'/'));
  } #nodeIdentity;
  existingProjectDirectory(path) {
    if (!isAbsolute(path) || path.split(/[\\/]/).includes('..') || /^[/\\]{2}/.test(path)) throw new CrewLinkError('file/unsafe-path');
    checkProjectPath(path);
    const dir = checkProjectPath(canonicalProjectPath(path));
    if (!this.canBindPath(dir)) throw new CrewLinkError('file/protected-path');
    try {
      if (!statSync(dir).isDirectory()) throw new Error();
      accessSync(dir, constants.R_OK | constants.X_OK);
    } catch { throw new CrewLinkError('file/project-unavailable'); }
    return dir;
  }
  get defaultProjectsRoot() { return this.#projectsRoot; }
  setDefaultProjectsRoot(path, actor) { requireOwner(actor); if (!isAbsolute(path)) throw new TypeError('Absolute projects root required'); const dir=canonicalProjectPath(path); if(!this.canBindPath(dir)) throw new CrewLinkError('file/protected-path'); this.#projectsRoot=dir; }
  #secrets;
  constructor(filename = ':memory:', { serializer = new ProjectFileAuthSerializer(), defaultProjectsRoot, rootDir, dataDir, secretService } = {}) {
    this.#secrets = secretService;
    if (rootDir && dataDir) {
      const base=path=>realpathSync(path).normalize('NFC').toLowerCase().replaceAll('\\','/').replace(/\/$/,'');
      this.#dataRoot=base(rootDir);
      this.#projectArea=base(dataDir)+'/projects';
    }
    this.serializer = serializer; this.#db = openDatabase(filename);
    this.schedules = new SchedulerStore(this.#db);
    this.#projectsRoot = canonicalProjectPath(defaultProjectsRoot ?? (filename === ':memory:' ? join(tmpdir(), `crewlink-${randomUUID()}`, 'projects') : join(dirname(filename), 'projects')));
    this.#db.exec(`CREATE TABLE IF NOT EXISTS company (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS employees (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS template_overrides (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS imported_templates (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, message_id TEXT UNIQUE NOT NULL, room_id TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS choice_receipts (
        message_id TEXT NOT NULL REFERENCES messages(message_id) ON DELETE CASCADE, question_count INTEGER NOT NULL, answers TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS choice_receipts_message ON choice_receipts(message_id);
      CREATE TABLE IF NOT EXISTS read_cursors (room_id TEXT PRIMARY KEY, seq INTEGER NOT NULL);
      INSERT OR IGNORE INTO read_cursors SELECT '',COALESCE(MAX(seq),0) FROM messages;
      CREATE INDEX IF NOT EXISTS messages_room_seq ON messages(room_id,seq);
      CREATE INDEX IF NOT EXISTS messages_room_sender_seq ON messages(room_id,json_extract(data,'$.authorPrincipalId'),seq);
      CREATE TABLE IF NOT EXISTS settings (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS provider_accounts (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS peer_dms (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS outgoing_links (id TEXT PRIMARY KEY, kind TEXT NOT NULL, projectId TEXT, dmRoomId TEXT, label TEXT NOT NULL, inviteCode TEXT NOT NULL UNIQUE, fileGrant TEXT NOT NULL, allowExternalDownload INTEGER NOT NULL, status TEXT NOT NULL, joinedPeersJson TEXT NOT NULL, createdAt INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS joined_links (id TEXT PRIMARY KEY, kind TEXT NOT NULL, roomId TEXT NOT NULL, hostLabel TEXT NOT NULL, hostNodeId TEXT NOT NULL, title TEXT NOT NULL, fileGrant TEXT NOT NULL, broughtEmployeeIdsJson TEXT NOT NULL, connectionStatus TEXT NOT NULL, createdAt INTEGER NOT NULL, outgoingLinkId TEXT, peerNodeId TEXT, allowExternalDownload INTEGER NOT NULL DEFAULT 0, sourceInviteId TEXT NOT NULL);`);
    const messageColumns = new Set(this.#db.prepare('PRAGMA table_info(messages)').all().map(column => column.name));
    for (const [column, fallback] of Object.entries({ attachments_json: '[]', attachment_text: '', reply_to_json: 'null', process_json: '[]' })) {
      if (!messageColumns.has(column)) this.#db.exec(`ALTER TABLE messages ADD COLUMN ${column} TEXT NOT NULL DEFAULT '${fallback}'`);
    }
    for (const table of ['outgoing_links', 'joined_links']) {
      const columns = new Set(this.#db.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name));
      if (!columns.has('shareHistory')) this.#db.exec(`ALTER TABLE ${table} ADD COLUMN shareHistory INTEGER NOT NULL DEFAULT 0`);
      if (!columns.has('historyScope')) transaction(this.#db, () => {
        this.#db.exec(`ALTER TABLE ${table} ADD COLUMN historyScope TEXT NOT NULL DEFAULT 'none';
          UPDATE ${table} SET historyScope='all' WHERE shareHistory=1`);
      });
      if (table === 'joined_links' && !columns.has('joinedSeq')) this.#db.exec('ALTER TABLE joined_links ADD COLUMN joinedSeq INTEGER NOT NULL DEFAULT 0');
      if (!columns.has('accessLevel')) this.#db.exec(`ALTER TABLE ${table} ADD COLUMN accessLevel TEXT`);
      if (!columns.has('allowExternalDownload')) this.#db.exec(`ALTER TABLE ${table} ADD COLUMN allowExternalDownload INTEGER NOT NULL DEFAULT 0`);
      if (!columns.has('transportChannel')) this.#db.exec(`ALTER TABLE ${table} ADD COLUMN transportChannel TEXT NOT NULL DEFAULT 'p2p'`);
      if (!columns.has('allowBrowserGuestFallback')) this.#db.exec(`ALTER TABLE ${table} ADD COLUMN allowBrowserGuestFallback INTEGER NOT NULL DEFAULT 0`);
    }
  }
  #get(table, key) {
    // A fixed set of internal table names. Never cache authorization decisions or rows.
    if (!this.#lookups.has(table)) this.#lookups.set(table, this.#db.prepare(`SELECT data FROM ${table} WHERE id=?`));
    const row = this.#lookups.get(table).get(key);
    return row ? JSON.parse(row.data) : null;
  }
  #put(table, row, actor) { assertExplicitCaller(actor); this.#db.prepare(`INSERT INTO ${table}(id,data) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data WHERE ${table}.data<>excluded.data`).run(row.id, JSON.stringify(row)); return row; }
  initialize(actor) {
    requireOwner(actor);
    return transaction(this.#db, () => {
      this.#migrateModelBindings(actor);
      const legacyCompany = this.#get('company', 'company');
      if (!legacyCompany) this.updateCompany({ name: '我的公司' }, actor);
      if (!this.getEmployee('steward')) this.createEmployee({ id: 'steward', templateKey: 'assistant', name: '默认管家', role: '公司总管', avatarPreset: 'steward', avatarTone: 'indigo', persona: BUILTIN_TEMPLATES.find(x => x.key === 'assistant').instructions }, actor);
      if (!this.#get('settings', 'userProfile')) this.updateUserProfile({ displayName: '我' }, actor);
      for (const employee of this.listEmployees()) {
        const before = JSON.stringify(employee);
        if (employee.id === 'steward' && employee.persona) employee.persona = employee.persona.replaceAll('建部门', '组团队').replaceAll('归属部门、', '岗位、').replaceAll('部门、', '团队、').replaceAll('create-department', 'create-project-group');
        // Upgrade the previous standard set only. A hand-picked subset stays restricted.
        if (['list_project_files','read_project_file','create_deliverable'].every(tool=>employee.tools.includes(tool)))
          employee.tools = [...new Set([...employee.tools,...FILE_TOOLS])];
        if (before !== JSON.stringify(employee)) this.#put('employees', employee, actor);
      }
      for (const project of this.listProjects()) {
        const before = JSON.stringify(project);
        if (/^\/(tmp|var)(?:\/|$)/.test(project.localDir)) { project.localDir = canonicalProjectPath(project.localDir); project.workspaceDir = project.localDir; }
        let coordinator = false;
        for (const member of project.members) if (/^(local|peer):/.test(member.principalId) && member.role === 'coordinator') {
          if (coordinator) member.role = 'executor'; else coordinator = true;
        }
        if (before !== JSON.stringify(project)) this.#put('projects', project, actor);
      }
      return this.getCompany();
    });
  }
  getUserProfile() { const row = this.#get('settings', 'userProfile'); if (!row) return { displayName: '我', ...avatarFields({}) }; const { id, ...profile } = row; return profile; }
  updateUserProfile(patch, actor) {
    requireOwner(actor); const row = { ...this.getUserProfile(), ...patch };
    if (typeof row.displayName !== 'string' || !row.displayName.trim() || row.displayName.length > 120) throw new TypeError('Invalid display name');
    this.#put('settings', { id: 'userProfile', displayName: row.displayName, ...avatarFields(row) }, actor); return this.getUserProfile();
  }
  getProviderAccount(accountId) { const row = this.#get('provider_accounts', id(accountId)); return row ? { ...row, ...normalizeProviderAccount(row) } : null; }
  listProviderAccounts() { return this.#db.prepare('SELECT data FROM provider_accounts ORDER BY rowid').all().map(x => { const row = JSON.parse(x.data); return { ...row, ...normalizeProviderAccount(row) }; }); }
  saveProviderAccount(input, actor) { requireOwner(actor); return this.#put('provider_accounts', normalizeProviderAccount(input), actor); }
  removeProviderAccount(accountId, actor) {
    requireOwner(actor);
    if (!this.getProviderAccount(accountId)) throw new CrewLinkError('provider/account-not-found');
    transaction(this.#db, () => {
      this.#db.prepare('DELETE FROM provider_accounts WHERE id=?').run(accountId);
      if (this.getDefaultModelConfig().providerAccountId === accountId) this.#put('settings', { id: 'defaultModelConfig', providerAccountId: null, modelId: null, reasoningEffort: 'off' }, actor);
      for (const employee of this.listEmployees()) {
        const key='helper:'+employee.id;
        if(this.#get('settings',key)?.model?.providerAccountId===accountId) this.#db.prepare('DELETE FROM settings WHERE id=?').run(key);
      }
      for (const employee of this.listEmployees()) if (employee.providerAccountId === accountId) this.updateEmployee(employee.id, { providerAccountId: null, modelId: null }, actor);
      for (const template of this.listTemplates()) if (template.providerAccountId === accountId) this.updateTemplate(template.key, { providerAccountId: null, modelId: null, reasoningEffort: 'inherit' }, actor);
    });
  }
  hasAccountConfiguration() { return Boolean(this.#get('settings', 'defaultModelConfig')) || this.listProviderAccounts().length > 0; }
  // Legacy-only migration. Preserve the old table and resolve bindings in their stored order.
  #migrateModelBindings(actor) {
    const hasGroups = this.#db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='model_groups'").get();
    const groups = hasGroups && this.#db.prepare('SELECT membersJson FROM model_groups WHERE id=? AND enabled=1');
    const migrate = (table, row) => {
      if (!row || !Object.hasOwn(row, 'modelGroupId')) return;
      const { modelGroupId, ...next } = row;
      if (modelGroupId) {
        const group = groups?.get(modelGroupId);
        const member = group && JSON.parse(group.membersJson).find(({providerAccountId, modelId}) => {
          const account = this.getProviderAccount(providerAccountId);
          const models = account && [...account.manualModels, ...account.discoveredModels];
          return account?.enabled && modelId && (!models.length || models.includes(modelId));
        });
        next.providerAccountId = member?.providerAccountId ?? null;
        next.modelId = member?.modelId ?? null;
        next.reasoningEffort = member?.reasoningEffort ?? (table === 'employees' ? 'inherit' : 'off');
      }
      this.#put(table, next, actor);
    };
    migrate('settings', this.#get('settings', 'defaultModelConfig'));
    for (const {data} of this.#db.prepare("SELECT data FROM employees WHERE json_type(data, '$.modelGroupId') IS NOT NULL").all())
      migrate('employees', JSON.parse(data));
  }
  getDefaultModelConfig() {
    const row = this.#get('settings', 'defaultModelConfig');
    if (!row) return { providerAccountId: null, modelId: null, reasoningEffort: 'off' };
    const { id, ...config } = row; return config;
  }
  setDefaultModelConfig(input, actor) {
    requireOwner(actor);
    const account = this.getProviderAccount(input.providerAccountId);
    if (!account?.enabled) throw new CrewLinkError('provider/account-unavailable');
    if (typeof input.modelId !== 'string' || !input.modelId.trim() || input.modelId.length > 256 || !REASONING_EFFORTS.includes(input.reasoningEffort)) throw new TypeError('Invalid default model');
    this.#put('settings', { id: 'defaultModelConfig', providerAccountId: input.providerAccountId, modelId: input.modelId, reasoningEffort: alignReasoningEffort(input.modelId, input.reasoningEffort, account) }, actor);
    return this.getDefaultModelConfig();
  }
  getLegacyProviderConfig() {
    return this.#get('settings', 'provider')?.providerConfig ?? this.getCompany()?.providerConfig ?? this.listEmployees().find(x => x.providerConfig)?.providerConfig ?? null;
  }
  migrateLegacyProvider(account, config, actor) {
    requireOwner(actor);
    transaction(this.#db, () => {
      this.saveProviderAccount(account, actor); this.setDefaultModelConfig(config, actor);
      for (const employee of this.listEmployees()) {
        const old = employee.providerConfig;
        if (old && (old.provider !== account.vendor || old.baseUrl !== account.baseUrl)) continue;
        const { providerConfig, ...row } = employee;
        this.#put('employees', { ...row, providerAccountId: old ? account.id : null, modelId: old?.modelId ?? null,
          reasoningEffort: old?.reasoning || employee.modelTier === 'reasoning' ? 'medium' : 'inherit' }, actor);
      }
    });
  }
  resolveEmployeeModel(employee) {
    const defaults = this.getDefaultModelConfig();
    let account = employee.providerAccountId ? this.getProviderAccount(employee.providerAccountId) : null;
    let modelId = employee.modelId;
    if (!account?.enabled) { account = this.getProviderAccount(defaults.providerAccountId ?? 'missing'); if (employee.providerAccountId) modelId = null; }
    modelId ||= defaults.modelId;
    const available = account ? [...account.discoveredModels, ...account.manualModels] : [];
    if (modelId && available.length && !available.includes(modelId)) { account = this.getProviderAccount(defaults.providerAccountId ?? 'missing'); modelId = defaults.modelId; }
    const reasoningEffort = employee.reasoningEffort && employee.reasoningEffort !== 'inherit' ? employee.reasoningEffort : defaults.reasoningEffort;
    if (account?.enabled && modelId) return { ...account, providerAccountId: account.id, modelId, apiKeyOptional: isLoopbackUrl(account.baseUrl), reasoningEffort: alignReasoningEffort(modelId, reasoningEffort, account) };
    // Old direct-runtime callers remain usable before the first account migration.
    if (!this.listProviderAccounts().length && !this.#get('settings', 'defaultModelConfig')) {
      const config = employee.providerConfig ?? (employee.modelTier === 'reasoning' ? { modelId: 'deepseek-reasoner' } : {});
      return { ...config, reasoningEffort: alignReasoningEffort(config.modelId ?? 'deepseek-chat', employee.reasoningEffort !== 'inherit' ? employee.reasoningEffort : employee.modelTier === 'reasoning' ? 'medium' : 'off') };
    }
    throw new CrewLinkError('provider/default-model-required');
  }
  requiredModel({providerAccountId,modelId}) {
    const account=this.getProviderAccount(providerAccountId);
    if (!account?.enabled || ![...account.manualModels,...account.discoveredModels].includes(modelId)) throw new CrewLinkError('provider/default-model-required');
    return this.resolveEmployeeModel({providerAccountId,modelId,reasoningEffort:'off'});
  }
  helperModel(employeeId) {
    const record=this.#get('settings','helper:'+id(employeeId));
    if (!record?.model) return null;
    try {
      const current=this.requiredModel(record.model);
      return current.baseUrl===record.baseUrl && current.vendor===record.vendor ? record.model : null;
    } catch { return null; }
  }
  setHelperModel({employeeId,model},actor) {
    requireOwner(actor);
    const employee = this.getEmployee(employeeId);
    if (!employee) throw new CrewLinkError('employee/not-found');
    if (model && employee.status !== 'active') throw new CrewLinkError('auth/tool-denied');
    const config=model && this.requiredModel(model);
    this.#put('settings',{id:'helper:'+id(employeeId),model,baseUrl:config?.baseUrl,vendor:config?.vendor},actor);
    return {employeeId,model};
  }
  getCompany() {
    const row = this.#get('company', 'company');
    if (row) delete row.permissionMode;
    return row;
  }
  updateCompany(patch, actor) {
    requireOwner(actor); const row = { name: '我的公司', description: '', ...this.getCompany(), ...patch, id: 'company' };
    if (Object.hasOwn(patch, 'permissionMode')) throw new TypeError('Set employee permissions individually');
    if (typeof row.name !== 'string' || !row.name.trim() || row.name.length > 200 || typeof row.description !== 'string' || row.description.length > 64000) throw new TypeError('Invalid company');
    const legacy = this.#get('company', 'company')?.permissionMode;
    this.#put('company', legacy === undefined ? row : { ...row, permissionMode: legacy }, actor);
    return row;
  }
  effectiveEmployeePolicy(employeeId, projectId) {
    const employee = this.getEmployee(employeeId);
    if (employee?.status !== 'active') throw new CrewLinkError('employee/unavailable');
    const project = projectId ? this.getProject(projectId) : null;
    if (projectId && !project) throw new CrewLinkError('file/project-unavailable');
    return limitEmployeePolicy(employee, project);
  }
  getEmployee(key) {
    const row = this.#get('employees', id(key));
    return cleanEmployee(row, row && !row.sandbox && !row.permissionLevel ? this.#get('company', 'company')?.permissionMode : undefined);
  }
  listEmployees() {
    const legacy = this.#get('company', 'company')?.permissionMode;
    return this.#db.prepare('SELECT data FROM employees ORDER BY rowid').all().map(x => cleanEmployee(JSON.parse(x.data), legacy));
  }
  createEmployee(input, actor) {
    requireOwner(actor); const key = id(input.id ?? randomUUID());
    if (this.getEmployee(key)) throw new CrewLinkError('employee/already-exists');
    return this.updateEmployee(key, { name: input.name ?? pickRandomEnglishName(this.listEmployees().map(x => x.name)), persona: '', templateDetached: !input.templateKey, modelTier: 'default', tools: [...FILE_TOOLS], status: 'active', ...input }, actor);
  }
  updateEmployee(key, input, actor) {
    requireOwner(actor); id(key);
    const previous = this.getEmployee(key);
    const { restoreStandardTools, unbindTemplate, ...patch } = input;
    if (unbindTemplate && patch.templateKey) throw new CrewLinkError('setup/invalid-arguments');
    if (unbindTemplate || (previous && patch.templateKey === null)) {
      patch.templateKey = null;
      patch.templateDetached = true;
    } else if (patch.templateKey) {
      patch.templateDetached = false;
    }
    const row = cleanEmployee({ ...previous, ...patch, ...employeePolicy(patch, previous ?? {}), id: key });
    const account = row.providerAccountId !== null && this.getProviderAccount(row.providerAccountId);
    if (row.providerAccountId !== null && !account) throw new CrewLinkError('provider/account-not-found');
    if ((row.modelId !== null && (typeof row.modelId !== 'string' || !row.modelId.trim() || row.modelId.length > 256)) || !['inherit', ...REASONING_EFFORTS].includes(row.reasoningEffort)) throw new TypeError('Invalid employee model');
    if (row.modelId && row.reasoningEffort !== 'inherit') row.reasoningEffort = alignReasoningEffort(row.modelId, row.reasoningEffort, account);
    if (row.providerConfig) row.providerConfig = normalizeProvider(row.providerConfig);
    if (!['active', 'disabled'].includes(row.status) || !['default', 'reasoning', 'fast'].includes(row.modelTier)
      || !Array.isArray(row.tools) || !row.tools.every(t => typeof t === 'string')) throw new TypeError('Invalid employee');
    if (restoreStandardTools === true || (row.sandbox === 'danger_full_access' && previous?.sandbox !== 'danger_full_access'))
      row.tools = [...new Set([...row.tools, ...FILE_TOOLS])];
    if (row.status==='disabled') this.#db.prepare('DELETE FROM settings WHERE id=?').run('helper:'+key);
    return this.#put('employees', row, actor);
  }
  #employeeBatch;
  get employeeBatchUndo() {
    return this.#employeeBatch ? { undoId: this.#employeeBatch.undoId, count: this.#employeeBatch.members.length } : null;
  }
  batchUpdateEmployees(input, actor) {
    const { members } = planEmployeeBatch(this, input, actor);
    const changed = transaction(this.#db, () => {
      const updates = [];
      for (const { id, config, before } of members) {
        const after = this.updateEmployee(id, config, actor);
        // A model ID is meaningful only with its account. Likewise permissions
        // may change the standard tool set in the same edit.
        const groups = [['role'], ['persona'], ['templateKey', 'templateDetached'], ['providerAccountId', 'modelId', 'reasoningEffort'], ['sandbox', 'approval', 'reviewer', 'tools']];
        const keys = groups.filter(group => group.some(key => !isDeepStrictEqual(before[key], after[key]))).flat();
        if (!keys.length) continue;
        const pick = source => Object.fromEntries(keys.map(key => [key, source[key]]));
        updates.push({ id, before: pick(before), after: pick(after) });
      }
      return updates;
    });
    if (!changed.length) return { count: 0 };
    this.#employeeBatch = { undoId: randomUUID(), members: changed };
    return this.employeeBatchUndo;
  }
  undoEmployeeBatch(undoId, actor) {
    requireOwner(actor);
    const batch = this.#employeeBatch;
    if (!batch || batch.undoId !== undoId) throw new CrewLinkError('employee/batch-changed');
    transaction(this.#db, () => {
      for (const { id, before, after } of batch.members) {
        const row = this.getEmployee(id);
        if (row?.status !== 'active' || Object.keys(after).some(key => !isDeepStrictEqual(row[key], after[key])) ||
            (before.providerAccountId && !this.getProviderAccount(before.providerAccountId))) throw new CrewLinkError('employee/batch-changed');
        // Restore the exact tools and policy, including custom restrictions
        // that the normal full-access transition would otherwise expand.
        if (Object.keys(before).length) this.#put('employees', { ...row, ...before }, actor);
      }
    });
    this.#employeeBatch = null;
    return { count: batch.members.length };
  }
  async deleteEmployee(key, actor) {
    requireOwner(actor); id(key);
    if (key === 'steward') throw new CrewLinkError('employee/protected');
    if (!this.getEmployee(key)) throw new CrewLinkError('employee/not-found');
    const principal = `local:${key}`;
    for (const project of this.listProjects()) if (!project.joinedLinkId && project.members.some(x => x.principalId === principal)) await this.setMember(project.id, principal, null, actor);
    return transaction(this.#db, () => {
      // Recheck after queued membership operations; retain message and usage history.
      for (const project of this.listProjects()) {
        project.members = project.members.filter(x => x.principalId !== principal); delete project.grants[principal];
        this.#put('projects', project, actor);
      }
      for (const joined of this.listJoinedLinks(actor)) if (joined.broughtEmployeeIdsJson.includes(key)) {
        this.#putLink('joined_links', { ...joined, broughtEmployeeIdsJson: joined.broughtEmployeeIdsJson.filter(x => x !== key) }, actor);
        const outgoing = joined.outgoingLinkId ? this.#getLink('outgoing_links', joined.outgoingLinkId) : null;
        const peer = outgoing?.joinedPeersJson.find(x => x.joinedLinkId === joined.id);
        if (peer) {
          const removed = peer.employees.filter(x => x.employeeId === key).map(x => x.principalId);
          peer.employees = peer.employees.filter(x => x.employeeId !== key);
          this.#putLink('outgoing_links', outgoing, actor);
          const host = outgoing.projectId ? this.getProject(outgoing.projectId) : null;
          if (host) { host.members = host.members.filter(x => !removed.includes(x.principalId)); for (const principalId of removed) delete host.grants[principalId]; this.#put('projects', host, actor); }
        }
      }
      this.#db.prepare('DELETE FROM settings WHERE id=?').run('helper:'+key);
      this.#db.prepare('DELETE FROM employees WHERE id=?').run(key);
      return { deleted: true, employeeId: key };
    });
  }
  getTemplate(templateKey) {
    const template = BUILTIN_TEMPLATES.find(x => x.key === templateKey && x.kind === 'agent')
      ?? (typeof templateKey === 'string' && this.#get('imported_templates', templateKey));
    if (!template) throw new CrewLinkError('template/not-found');
    const { id: ignored, ...patch } = this.#get('template_overrides', templateKey) ?? {};
    const { skillIds, skillModes, skills, defaultSkills, ...row } = { ...template, prompt: template.instructions, providerAccountId: null, modelId: null, ...patch };
    const recommendedModel = row.source === 'imported' ? null : recommendModel(row, this.listProviderAccounts(), this.getDefaultModelConfig());
    const fields = row.source === 'imported' ? fieldsOf(row, 'key kind source name role instructions summary avatarPreset avatarTone avatarImage modelTier reasoningEffort providerAccountId modelId prompt') : row;
    return { ...fields, ...migratePermission(row), recommendedModel, persona: row.prompt, instructions: row.prompt };
  }
  listTemplates() {
    const imported = this.#db.prepare('SELECT id FROM imported_templates ORDER BY rowid').all();
    return [...BUILTIN_TEMPLATES.filter(x => x.kind === 'agent').map(x => this.getTemplate(x.key)),
      ...imported.map(x => this.getTemplate(x.id))];
  }
  importExchange(pack, registry, actor) {
    requireOwner(actor);
    const { templates, skills } = validatePack(pack);
    return registry.importExchange(this.#db, skills, () => {
      for (const { name, role, prompt } of templates) {
        this.restoreImportedTemplate({ key: 'imported-' + randomUUID(), name, role, instructions: prompt }, actor);
      }
      return { templates: templates.length, skills: skills.length };
    }, actor);
  }
  restoreImportedTemplate({ key, name, role, instructions }, actor) {
    requireOwner(actor);
    if (typeof key !== 'string' || !/^imported-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(key)) throw new CrewLinkError('exchange/invalid');
    validatePack({ format: 'crewlink.exchange', version: 1, kind: 'employee', templates: [{ name, role, prompt: instructions }], skills: [] });
    const template = { key, kind: 'agent', source: 'imported', name, role, instructions,
      summary: '本地导入 · ' + role, avatarPreset: 'partner', avatarTone: 'cyan',
      ...employeePolicy({ sandbox: 'read_only' }), modelTier: 'default', reasoningEffort: 'inherit' };
    this.#db.prepare('INSERT INTO imported_templates(id,data) VALUES(?,?)').run(key, JSON.stringify(template));
    return template;
  }
  previewTemplate(templateKey, patch, actor) {
    requireOwner(actor); const previous = this.getTemplate(templateKey);
    const allowed = ['avatarPreset', 'avatarTone', 'avatarImage', 'prompt', 'providerAccountId', 'modelId', 'reasoningEffort'];
    if (!patch || typeof patch !== 'object' || Array.isArray(patch) || Object.keys(patch).some(key => !allowed.includes(key))) throw new TypeError('Invalid template defaults');
    const row = { ...previous, ...patch }; avatarFields(row);
    if (typeof row.prompt !== 'string' || row.prompt.length > 128000 || !['inherit', ...REASONING_EFFORTS].includes(row.reasoningEffort)) throw new TypeError('Invalid template defaults');
    const account = row.providerAccountId !== null && this.getProviderAccount(row.providerAccountId);
    if (row.providerAccountId !== null && !account) throw new CrewLinkError('provider/account-not-found');
    if (row.modelId !== null && (typeof row.modelId !== 'string' || !row.modelId.trim() || row.modelId.length > 256)) throw new TypeError('Invalid template model');
    if (row.modelId && row.reasoningEffort !== 'inherit') row.reasoningEffort = alignReasoningEffort(row.modelId, row.reasoningEffort, account);
    return Object.fromEntries(allowed.filter(key => row[key] !== undefined).map(key => [key, row[key]]));
  }
  updateTemplate(templateKey, patch, actor) {
    const defaults = this.previewTemplate(templateKey, patch, actor);
    this.#put('template_overrides', { id:templateKey, ...defaults }, actor);
    return this.getTemplate(templateKey);
  }
  resetTemplate(templateKey, actor) { requireOwner(actor); this.getTemplate(templateKey); this.#db.prepare('DELETE FROM template_overrides WHERE id=?').run(templateKey); return this.getTemplate(templateKey); }
  applyTemplate(templateKey, actor, overrides = {}) {
    requireOwner(actor); const template = this.getTemplate(templateKey);
    const { avatarPreset, avatarTone, avatarImage, providerAccountId, modelId, reasoningEffort, modelTier } = template;
    return this.createEmployee({ role: template.role, avatarPreset, avatarTone, avatarImage, providerAccountId, modelId, reasoningEffort, modelTier, ...template.recommendedModel, ...overrides, ...employeePolicy(overrides, template), name: overrides.name ?? pickRandomEnglishName(this.listEmployees().map(x => x.name)), persona: overrides.persona ?? template.prompt, templateKey }, actor);
  }
  lastProjectActivity(projectId) {
    const row = this.#db.prepare('SELECT data FROM messages WHERE room_id=? ORDER BY seq DESC LIMIT 1').get(id(projectId));
    return row ? JSON.parse(row.data).createdAt : null;
  }
  commitTeam(plan, actor) {
    requireOwner(actor);
    if (!plan.members?.length || (plan.mode !== 'project' && (plan.mode !== 'private' || plan.members.length !== 1))) throw new CrewLinkError('setup/invalid-arguments');
    let directory;
    try {
      return transaction(this.#db, () => {
        const employeeIds = plan.members.map(member => {
          if (member.employeeId) {
            if (this.getEmployee(member.employeeId)?.status !== 'active') throw new CrewLinkError('employee/unavailable');
            return member.employeeId;
          }
          const { name, role, persona, sandbox, approval, reviewer, reasoningEffort, providerAccountId, modelId } = member.profile;
          const employee = this.applyTemplate(member.templateKey, actor, { name, role, persona, sandbox, approval, reviewer, reasoningEffort, providerAccountId, modelId });
          return employee.id;
        });
        if (new Set(employeeIds).size !== employeeIds.length || employeeIds.includes('steward')) throw new CrewLinkError('setup/invalid-arguments');
        const owner = principalOf(actor);
        let projectId, roomId = `private:${owner}:${employeeIds[0]}`, audience = [owner, `local:${employeeIds[0]}`];
        if (plan.mode === 'project') {
          if (!plan.localDir) directory = this.#createProjectDirectory(plan.projectName);
          const project = this.createProject({ name: plan.projectName, ...plan.projectOptions, workspaceDir: plan.localDir ?? directory }, actor);
          project.members.push(...employeeIds.map((employeeId, index) => ({ principalId: `local:${employeeId}`, role: index ? 'executor' : 'coordinator' })));
          this.#put('projects', project, actor);
          roomId = projectId = project.id;
          audience = project.members.map(row => row.principalId);
        }
        const message = this.appendMessage({ roomId, text: plan.goal, role: 'assistant', visibilityScope: 'room_public',
          audience, authorPrincipalId: 'local:steward', authorLabel: this.getEmployee('steward').name }, actor);
        return { projectId, employeeIds, message };
      });
    } catch (error) {
      // Only the new, still-empty directory belongs to this transaction.
      if (directory) try { rmdirSync(directory); } catch { /* Never remove another writer's files. */ }
      throw error;
    }
  }
  #project(row) {
    // Same-device preview reads from the live owner projection, including role
    // changes, removals and old rooms created before roster sync existed.
    if (row?.joinedLinkId && row.status === 'active' && this.#nodeIdentity) {
      const joined = this.#getLink('joined_links',row.joinedLinkId);
      row.allowExternalDownload = joined?.allowExternalDownload === true;
      const link = joined?.outgoingLinkId && this.#getLink('outgoing_links',joined.outgoingLinkId);
      const host = link?.projectId && this.#get('projects',link.projectId);
      if (host && host.status === 'active') this.#replaceRoster(row,joined.broughtEmployeeIdsJson,this.#hostRoster(host,joined));
    }
    return row ? {
    ...fieldsOf(row, 'id name localDir status ownerPrincipalId members joinedLinkId external'), coordinationMode: row.coordinationMode ?? 'coordinator_summary', ...migrateProjectPolicy(row), allowExternalDownload: row.allowExternalDownload ?? false, goal: row.goal ?? '',
    description: [...new Set([row.description, row.background].filter(value => typeof value === 'string' && value))].join('\n\n'),
    grants: Object.fromEntries(Object.entries(row.grants ?? {}).map(([key, grant]) => [key, normalizeExternalGrant(grant)])), kind: 'project_group', workspaceDir: row.workspaceDir ?? row.localDir } : null; }
  getProject(key) { return this.#project(this.#get('projects', id(key))); }
  listProjects() { return this.#db.prepare('SELECT data FROM projects ORDER BY rowid').all().map(x => this.#project(JSON.parse(x.data))); }
  listProjectMembers(key) { return this.getProject(key)?.members ?? []; }
  // Local employee names alone cannot distinguish a namesake brought by a partner.
  // Check only this room's current members, without giving the caller any link or profile data.
  canUseProjectEmployeeName(project, name) {
    if (this.getUserProfile().displayName.trim() === name) return false;
    const external = new Set(project.members.map(m=>m.principalId).filter(id=>/^(peer|human):/.test(id)));
    if (!external.size) return true;
    const links = this.#db.prepare("SELECT joinedPeersJson FROM outgoing_links WHERE projectId=? AND status='active'").all(project.id);
    for (const link of links) for (const peer of JSON.parse(link.joinedPeersJson)) {
      for (const member of [peer,...(peer.employees ?? [])]) {
        if (!external.has(member.principalId)) continue;
        const label = (member.name ?? member.label)?.trim();
        if (!label || label === name) return false;
        external.delete(member.principalId);
      }
    }
    return external.size === 0;
  }
  defaultProjectEmployee(projectId) {
    const active = this.listProjectMembers(projectId).filter(m => m.principalId.startsWith('local:') &&
      this.getEmployee(m.principalId.slice(6))?.status === 'active');
    return (active.find(m => m.role === 'coordinator') ?? active[0])?.principalId.slice(6);
  }
  createProject(input, actor) {
    requireOwner(actor); const key = id(input.id ?? randomUUID());
    if (this.getProject(key)) throw new CrewLinkError('project/already-exists');
    if (typeof (input.name ?? key) !== 'string' || !(input.name ?? key).trim() || (input.name ?? key).length > 200 || !['active', 'archived'].includes(input.status ?? 'active')) throw new TypeError('Invalid project');
    const ownerPrincipalId = principalOf(actor);
    const memberIds = new Set(input.memberIds ?? []);
    if (input.includeSteward) memberIds.delete('steward');
    const members = Array.from(memberIds, employeeId => {
      if (this.getEmployee(id(employeeId))?.status !== 'active') throw new CrewLinkError('employee/unavailable');
      return { principalId: 'local:' + employeeId, role: 'executor' };
    });
    const localDir = input.workspaceDir || input.localDir || this.#createProjectDirectory(input.name ?? key);
    const row = { id: key, name: input.name ?? key, kind: 'project_group', localDir, workspaceDir: localDir, status: input.status ?? 'active',
      ...projectPolicy(input), coordinationMode: input.coordinationMode ?? DEFAULT_COORDINATION_MODE, allowExternalDownload: input.allowExternalDownload ?? true, goal: input.goal ?? '', description: input.description ?? '',
      ownerPrincipalId, members: [{ principalId: ownerPrincipalId, role: 'coordinator' }, ...(input.includeSteward === true ? [{ principalId: 'local:steward', role: 'member' }] : []), ...members], grants: {} };
    this.#validateProject(row);
    mkdirSync(row.localDir, { recursive: true, mode: 0o700 });
    row.localDir = realpathSync(row.localDir); row.workspaceDir = row.localDir;
    return this.#put('projects', row, actor);
  }
  #createProjectDirectory(name) {
    checkProjectPath(this.#projectsRoot);
    mkdirSync(this.#projectsRoot, { recursive: true, mode: 0o700 });
    const safe = String(name).normalize('NFKC').replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, '-').replace(/^[. ]+|[. ]+$/g, '').slice(0, 80) || 'project';
    const folder = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(safe) ? `project-${safe}` : safe;
    const target = checkProjectPath(join(this.#projectsRoot, folder));
    try { mkdirSync(target, { mode: 0o700 }); return target; } catch (error) { if (error.code !== 'EEXIST') throw error; }
    return mkdtempSync(`${target}-`);
  }
  #validateProject(row, canonicalize = true) {
    if (typeof row.name !== 'string' || !row.name.trim() || row.name.length > 200) throw new TypeError('Invalid project name');
    if (!COORDINATION_MODES.includes(row.coordinationMode) || typeof row.allowExternalDownload !== 'boolean' || ['goal', 'description'].some(key => typeof row[key] !== 'string' || row[key].length > 64000)) throw new TypeError('Invalid project policy');
    if (typeof row.localDir !== 'string' || !isAbsolute(row.localDir) || /^[\\]{2}|^\/\//.test(row.localDir)
      || !['active', 'archived'].includes(row.status)) throw new TypeError('Invalid project');
    row.localDir = checkProjectPath(canonicalize ? canonicalProjectPath(row.localDir) : row.localDir); row.workspaceDir = row.localDir;
    if (!this.canBindPath(row.localDir)) throw new CrewLinkError('file/protected-path');
  }
  updateProject(key, patch, actor, expected) {
    requireOwner(actor);
    return this.serializer.run(key, () => {
      const row = this.getProject(key); if (!row) throw new CrewLinkError('project/not-found');
      if (row.joinedLinkId || row.ownerPrincipalId !== principalOf(actor)) throw new CrewLinkError('auth/project-owner-required');
      if (expected && !isDeepStrictEqual(expected, row)) throw new CrewLinkError('setup/plan-changed');
      if (expected && patch.localDir && this.existingProjectDirectory(patch.localDir) !== patch.localDir) throw new CrewLinkError('setup/plan-changed');
      if (Object.hasOwn(patch, 'workspaceDir')) patch = { ...patch, localDir: patch.workspaceDir };
      const downloadsChanged = Object.hasOwn(patch, 'allowExternalDownload') && patch.allowExternalDownload !== row.allowExternalDownload;
      const directoryChanged = Object.hasOwn(patch, 'localDir') && normalize(patch.localDir) !== row.localDir;
      Object.assign(row, projectPolicy(patch, row));
      for (const field of ['name', 'localDir', 'status', 'allowExternalDownload', 'goal', 'description', 'coordinationMode']) if (Object.hasOwn(patch, field)) row[field] = patch[field];
      this.#validateProject(row, directoryChanged);
      const updated = transaction(this.#db, () => {
        if (downloadsChanged) {
          for (const grant of Object.values(row.grants)) grant.allowExternalDownload = row.allowExternalDownload;
          for (const link of this.listOutgoingLinks(actor).filter(link => link.projectId === key && link.status === 'active')) {
            this.#putLink('outgoing_links', { ...link, allowExternalDownload: row.allowExternalDownload }, actor);
            for (const peer of link.joinedPeersJson) {
              const joined = peer.joinedLinkId && this.#getLink('joined_links', peer.joinedLinkId);
              if (joined) {
                const next = this.#putLink('joined_links', { ...joined, allowExternalDownload: row.allowExternalDownload }, actor);
                if (next.shareHistory) this.#syncHistory(row,next,actor);
                if (next.allowExternalDownload) this.#restoreLocalFiles(row,next,peer);
              }
            }
          }
        }
        return this.#put('projects', row, actor);
      });
      // A successful owner rebind also renews the pin when the path string is identical.
      if (Object.hasOwn(patch, 'localDir')) this.#directoryBindings.set(key, Symbol());
      return updated;
    });
  }
  dissolveProject(key, actor, expected) {
    requireOwner(actor);
    return this.serializer.run(key, () => transaction(this.#db, () => {
      const project = this.getProject(key);
      if (!project || project.joinedLinkId || project.ownerPrincipalId !== principalOf(actor)) throw new CrewLinkError('auth/project-owner-required');
      if (expected && !isDeepStrictEqual(expected, project)) throw new CrewLinkError('setup/plan-changed');
      for (const link of this.listOutgoingLinks(actor).filter(x => x.projectId === key && x.status === 'active')) {
        for (const peer of [...link.joinedPeersJson]) this.#disconnectPeer(link, peer, actor);
        this.#putLink('outgoing_links', { ...link, status: 'revoked' }, actor);
      }
      for (const joined of this.listJoinedLinks(actor).filter(x => x.roomId === key)) {
        const outgoing = joined.outgoingLinkId ? this.#getLink('outgoing_links', joined.outgoingLinkId) : null;
        const peer = outgoing?.joinedPeersJson.find(x => x.joinedLinkId === joined.id);
        if (peer) { this.#disconnectPeer(outgoing, peer, actor); this.#putLink('outgoing_links', outgoing, actor); }
        this.#putLink('joined_links', { ...joined, connectionStatus: 'offline', fileGrant: 'chat_only', allowExternalDownload: false }, actor);
      }
      const row = this.getProject(key);
      row.status = 'archived'; row.grants = {}; row.members = row.members.filter(x => !/^(peer|human):/.test(x.principalId) || x.principalId === row.ownerPrincipalId);
      return this.#put('projects', row, actor);
    })).then(result => this.#afterRevocation(result));
  }
  setMember(key, principalId, role, actor, expected) {
    requireOwner(actor); id(principalId);
    if (!['coordinator', 'executor', 'member', null].includes(role)) throw new TypeError('Invalid role');
    return this.serializer.run(key, () => {
      const row = this.getProject(key); if (!row) throw new CrewLinkError('project/not-found');
      if (row.joinedLinkId || row.ownerPrincipalId !== principalOf(actor)) throw new CrewLinkError('auth/project-owner-required');
      if (expected && !isDeepStrictEqual(expected, row)) throw new CrewLinkError('setup/plan-changed');
      if (principalId === row.ownerPrincipalId) throw new CrewLinkError('auth/immutable-owner');
      if (role === 'coordinator' && /^(local|peer):/.test(principalId)) for (const member of row.members) {
        if (/^(local|peer):/.test(member.principalId) && member.role === 'coordinator') member.role = 'executor';
      }
      row.members = row.members.filter(x => x.principalId !== principalId);
      if (role) row.members.push({ principalId, role }); else delete row.grants[principalId];
      return this.#put('projects', row, actor);
    });
  }
  inheritExternalGrant(key, principalId, actor) {
    requireOwner(actor);
    const parent = /^peer:([a-f0-9]{64}):/.exec(principalId);
    return this.serializer.run(key, () => {
      const project = this.getProject(key), human = parent && 'human:' + parent[1];
      if (project?.status !== 'active' || project.joinedLinkId || project.ownerPrincipalId !== principalOf(actor) ||
          !human || !project.grants[human] || ![human,principalId].every(id => project.members.some(m => m.principalId === id)))
        throw new CrewLinkError('auth/not-member');
      project.grants[principalId] = {...project.grants[human]};
      return this.#put('projects',project,actor);
    });
  }
  setProjectGrant(key, principalId, patch, actor) {
    requireOwner(actor); id(principalId);
    if (!/^(peer|human):/.test(principalId)) throw new CrewLinkError('auth/external-member-required');
    return this.serializer.run(key, () => transaction(this.#db, () => {
      const project = this.getProject(key);
      if (!project?.members.some(x => x.principalId === principalId)) throw new CrewLinkError('auth/not-member');
      if (project.status !== 'active') throw new CrewLinkError('project/archived');
      if (project.joinedLinkId || project.ownerPrincipalId !== principalOf(actor)) throw new CrewLinkError('auth/project-owner-required');
      // A brought employee has no independent grant. Resolve either row to its device.
      const parent = principalId.startsWith('peer:') && 'human:' + principalId.split(':')[1];
      if (parent && project.grants[parent]) principalId = parent;
      const grant = patchExternalGrant(project.grants[principalId], { ...patch, allowExternalDownload: project.allowExternalDownload });
      project.grants[principalId] = grant;
      if (principalId.startsWith('human:')) {
        const prefix = `peer:${principalId.slice(6)}:`;
        for (const member of project.members) {
          if (member.principalId.startsWith(prefix)) project.grants[member.principalId] = { ...grant };
        }
        const invitations = this.#db.prepare("SELECT joinedPeersJson FROM outgoing_links WHERE projectId=? AND status='active'").all(key);
        for (const link of invitations) {
          const peer = JSON.parse(link.joinedPeersJson).find(p => p.principalId === principalId);
          const joined = peer?.joinedLinkId && this.#getLink('joined_links', peer.joinedLinkId);
          if (joined) this.#putLink('joined_links', { ...joined, ...grant }, actor);
        }
      }
      return this.#put('projects', project, actor);
    }));
  }
  capabilities(projectId, actorOrPrincipal) {
    const principal = typeof actorOrPrincipal === 'string' ? actorOrPrincipal : principalOf(actorOrPrincipal);
    const row = this.getProject(projectId);
    const member = row?.status === 'active' && row.members.some(x => x.principalId === principal);
    const joined = row?.joinedLinkId && this.#getLink('joined_links', row.joinedLinkId);
    const owner = member && !row.joinedLinkId && principal === row.ownerPrincipalId;
    const employee = principal.startsWith('local:') ? this.getEmployee(principal.slice(6)) : null;
    const active = member && (!/^(peer|human):/.test(principal) || row.grants[principal])
      && (!principal.startsWith('local:') || employee?.status === 'active')
      && (!row.joinedLinkId || ((!employee || joined?.broughtEmployeeIdsJson.includes(employee.id)) && joined?.roomId === projectId && (joined.connectionStatus === 'connected' || (joined.connectionStatus === 'local_preview' && joined.outgoingLinkId))));
    // Legacy project tool selections must not suppress the internal workspace itself.
    // In shared rooms retain the previous explicit file scope for every handoff.
    const external = row?.joinedLinkId || row?.members.some(member => /^(peer|human):/.test(member.principalId));
    const effectiveTools = employee ? (external && employee.tools.length ? employee.tools : FILE_TOOLS) : [];
    const employeeGrant = effectiveTools.some(tool => ['read_project_file', 'list_project_files', 'read_project_files', 'search_project_files'].includes(tool))
      ? (effectiveTools.some(tool => ['create_deliverable', 'write_project_file','edit_project_file'].includes(tool)) ? 'read_and_deliver' : 'read_only') : 'chat_only';
    const local = owner || (employee && !row?.joinedLinkId);
    const grant = joined && (principal === row.ownerPrincipalId || employee) ? joined : row?.grants[principal];
    let fileGrant = active ? (local ? 'read_and_deliver' : grant?.fileGrant ?? 'chat_only') : 'chat_only';
    if (employee && !joined && (fileGrant === 'read_and_deliver' || employeeGrant === 'chat_only')) fileGrant = employeeGrant;
    return {
      canChat: Boolean(active && (local || canPost(grant?.accessLevel))),
      canInvokeEmployees: Boolean(active && (local || canAssign(grant?.accessLevel))),
      canModifyOriginal: Boolean(active && fileGrant === 'read_and_deliver' && (local || canAssign(grant?.accessLevel))),
      roomIds: active ? [projectId] : [], fileIds: fileGrant !== 'chat_only' ? [projectId] : [], fileGrant,
      isOwner: Boolean(active && local), allowExternalDownload: Boolean(active && fileGrant !== 'chat_only' && (owner || (grant?.allowExternalDownload && (joined || row.allowExternalDownload)))),
    };
  }
  configureNodeIdentity(identity, actor) {
    requireOwner(actor);
    if (!/^[a-f0-9]{64}$/.test(identity?.nodeId)) throw new TypeError('Invalid node identity');
    this.#nodeIdentity = { nodeId: identity.nodeId };
    this.#db.exec("UPDATE joined_links SET connectionStatus='offline' WHERE kind='project_group' AND outgoingLinkId IS NULL AND connectionStatus IN ('connected','syncing')");
  }
  getLastBackupAt() { return this.#get('settings', 'lastBackup')?.createdAt ?? null; }
  recordBackup(createdAt, actor) {
    requireOwner(actor);
    this.#put('settings', { id: 'lastBackup', createdAt }, actor);
  }
  // A steward can change the destination, never move or erase its credential.
  #meetingSecret(baseUrl) {
    return 'asr.' + createHash('sha256').update(transcriptionEndpoint(baseUrl)).digest('hex').slice(0, 48);
  }
  getMeetingTranscription() {
    const config = transcriptionConfig(this.#get('settings', 'meetingTranscription')?.value ?? DEFAULT_TRANSCRIPTION);
    return { ...config, hasApiKey: Boolean(this.#secrets?.has(this.#meetingSecret(config.baseUrl))) };
  }
  getMeetingApiKey() {
    const { baseUrl, hasApiKey } = this.getMeetingTranscription();
    if (!hasApiKey) return null;
    try { return this.#secrets.get(this.#meetingSecret(baseUrl)); }
    catch { throw new CrewLinkError('meeting/key-storage'); }
  }
  planMeetingTranscription(patch) {
    try {
      const next = transcriptionConfig({ ...this.getMeetingTranscription(), ...patch });
      return { ...next, hasApiKey: Boolean(this.#secrets?.has(this.#meetingSecret(next.baseUrl))) };
    } catch { throw new CrewLinkError('meeting/invalid-settings'); }
  }
  updateMeetingTranscription(patch, actor) {
    requireOwner(actor);
    const { hasApiKey, ...value } = this.planMeetingTranscription(patch);
    const key = patch.apiKey?.trim();
    if ((patch.apiKey && !key) || (key && (/[^!-~]/.test(key) || key.length > 16384 ||
        [value.baseUrl, value.model, value.language].some(field => field === key || (key.length >= 8 && field.includes(key))))))
      throw new CrewLinkError('meeting/invalid-key');
    const name = this.#meetingSecret(value.baseUrl);
    if (key === '' && name !== this.#meetingSecret(this.getMeetingTranscription().baseUrl))
      throw new CrewLinkError('meeting/invalid-settings');
    // Stage SQLite first. A rejected write leaves the credential untouched, and a
    // keychain failure rolls the staged settings back before any caller can read them.
    transaction(this.#db, () => {
      this.#put('settings', { id: 'meetingTranscription', value }, actor);
      try {
        if (key) this.#secrets.set(name, key);
        else if (key === '' && hasApiKey) this.#secrets.delete(name);
      } catch { throw new CrewLinkError('meeting/key-storage'); }
    });
    return this.getMeetingTranscription();
  }
  getMeetingMinutesFormat() { return this.#get('settings', 'meetingMinutesFormat')?.value ?? ''; }
  setMeetingMinutesFormat(value, actor) {
    requireOwner(actor);
    this.#put('settings', { id: 'meetingMinutesFormat', value: value.trim() }, actor);
  }
  getNetworkConfig() {
    const row = this.#get('settings', 'network');
    if (!row) return { ...DEFAULT_NETWORK_CONFIG };
    const { id: key, ...config } = row;
    return normalizeNetworkConfig(config);
  }
  setNetworkConfig(input, actor) {
    requireOwner(actor);
    normalizeNetworkConfig(input);
    const config = normalizeNetworkConfig({ ...this.getNetworkConfig(), ...input });
    this.#put('settings', { id: 'network', ...config }, actor);
    return config;
  }
  #linkRow(table, row) {
    if (!row) return null;
    let localOnly = table === 'outgoing_links' && row.kind === 'project_group';
    if (localOnly) {
      try { localOnly = !this.#parseInvite(row.inviteCode).ticket; } catch { /* A legacy record remains revocable. */ }
    }
    const grant = normalizeExternalGrant({ ...row, allowExternalDownload: Boolean(row.allowExternalDownload) });
    return { ...row, ...(localOnly && {localOnly:true}), ...historyFields(row), ...grant,
      allowExternalDownload: grant.allowExternalDownload && grant.fileGrant !== 'chat_only',
      allowBrowserGuestFallback: Boolean(row.allowBrowserGuestFallback),
      ...(table === 'outgoing_links' ? { joinedPeersJson: JSON.parse(row.joinedPeersJson) } : { broughtEmployeeIdsJson: JSON.parse(row.broughtEmployeeIdsJson) }) };
  }
  #getLink(table, key) { return this.#linkRow(table, this.#db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id(key))); }
  #putLink(table, row, actor) {
    requireOwner(actor);
    const columns = table === 'outgoing_links'
      ? ['id', 'kind', 'projectId', 'dmRoomId', 'label', 'inviteCode', 'fileGrant', 'allowExternalDownload', 'status', 'joinedPeersJson', 'createdAt', 'transportChannel', 'allowBrowserGuestFallback', 'accessLevel', 'shareHistory', 'historyScope']
      : ['id', 'kind', 'roomId', 'hostLabel', 'hostNodeId', 'title', 'fileGrant', 'broughtEmployeeIdsJson', 'connectionStatus', 'createdAt', 'outgoingLinkId', 'peerNodeId', 'allowExternalDownload', 'sourceInviteId', 'joinedSeq', 'transportChannel', 'allowBrowserGuestFallback', 'accessLevel', 'shareHistory', 'historyScope'];
    row = { joinedSeq:0, ...row, ...historyFields(row) };
    const values = columns.map(key => key.endsWith('Json') ? JSON.stringify(row[key]) : typeof row[key] === 'boolean' ? Number(row[key]) : row[key] ?? null);
    this.#db.prepare(`INSERT INTO ${table}(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')}) ON CONFLICT(id) DO UPDATE SET ${columns.slice(1).map(key => `${key}=excluded.${key}`).join(',')}`).run(...values);
    return this.#getLink(table, row.id);
  }
  listOutgoingLinks(actor) { requireOwner(actor); return this.#db.prepare('SELECT * FROM outgoing_links ORDER BY rowid').all().map(x => this.#linkRow('outgoing_links', x)); }
  listJoinedLinks(actor) { requireOwner(actor); return this.#db.prepare('SELECT * FROM joined_links ORDER BY rowid').all().map(x => this.#linkRow('joined_links', x)); }
  listPeerDms(actor) { requireOwner(actor); return this.#db.prepare('SELECT data FROM peer_dms ORDER BY rowid').all().map(x => JSON.parse(x.data)); }
  getPeerDm(roomId, actor) { requireOwner(actor); return this.#get('peer_dms', id(roomId)); }
  #newPeerDm(label, actor, extra = {}) {
    return this.#put('peer_dms', { id: randomUUID(), kind: 'peer_dm', name: label, status: 'active', ownerPrincipalId: principalOf(actor), createdAt: Date.now(), ...extra }, actor);
  }
  #validateLinkGrant(input) { normalizeExternalGrant(input); if (typeof input.allowExternalDownload !== 'boolean') throw new TypeError('Invalid link grant'); }
  createInvite(input, actor) {
    requireOwner(actor);
    if (!this.#nodeIdentity) throw new CrewLinkError('link/node-identity-required');
    if (!['project_group', 'peer_dm'].includes(input.kind)) throw new TypeError('Invalid link kind');
    if (input.kind === 'peer_dm' && input.projectId) throw new TypeError('Peer DM cannot bind a project');
    const project = input.kind === 'project_group' ? this.getProject(input.projectId) : null;
    if (input.kind === 'project_group' && (!project || project.joinedLinkId || project.status !== 'active' || project.ownerPrincipalId !== principalOf(actor))) throw new CrewLinkError('auth/project-owner-required');
    const grant = project
      ? normalizeExternalGrant({ accessLevel: input.accessLevel ?? DEFAULT_EXTERNAL_ACCESS, allowExternalDownload: project.allowExternalDownload })
      : normalizeExternalGrant({ accessLevel: 'chat_only', ...input, allowExternalDownload: false });
    this.#validateLinkGrant(grant);
    const label = this.#redactPartner(publicText(input.label ?? project?.name ?? '伙伴私聊'));
    const history = historyFields(project ? input : null);
    if (typeof label !== 'string' || !label.trim() || label.length > 120) throw new TypeError('Invalid link label');
    return transaction(this.#db, () => {
      const linkId = randomUUID(), dm = input.kind === 'peer_dm' ? this.#newPeerDm(label, actor, { outgoingLinkId: linkId }) : null;
      const network = this.getNetworkConfig(), domain = network.mode === 'domain_preferred' && network.customDomainUrl;
      const transportChannel = domain ? 'domain_with_p2p_fallback' : 'p2p';
      const allowBrowserGuestFallback = Boolean(domain && network.allowBrowserGuestFallback);
      const payload = { id: linkId, kind: input.kind, nodeId: this.#nodeIdentity.nodeId, secret: randomBytes(32).toString('hex'), label, hostLabel: this.#redactPartner(publicMember(this.getUserProfile(), 'owner').name), ...grant,
        ...(project && { ...history, ...(input.ticket ? {ticket:input.ticket} : {members:this.#hostRoster(project, grant)}) }),
        transportChannel, allowBrowserGuestFallback, p2pFallback: { protocol: 'crewlink://v1', nodeId: this.#nodeIdentity.nodeId } };
      let encodedPayload = Buffer.from(JSON.stringify(payload)).toString('base64url');
      // Large authenticated rosters travel in the handshake, never truncate a roster.
      if (encodedPayload.length > 7900 && payload.members) {
        delete payload.members;
        encodedPayload = Buffer.from(JSON.stringify(payload)).toString('base64url');
      }
      const inviteCode = domain ? `${domain}/join/${encodedPayload}` : `crewlink://v1/${encodedPayload}`;
      return this.#putLink('outgoing_links', { id: linkId, kind: input.kind, projectId: project?.id ?? null, dmRoomId: dm?.id ?? null, label, inviteCode, ...grant, ...history, transportChannel, allowBrowserGuestFallback, status: 'active', joinedPeersJson: [], createdAt: Date.now() }, actor);
    });
  }
  #parseInvite(code) {
    try {
      if (typeof code !== 'string' || code.length > 8192 || /[\x00-\x20\\]/.test(code)) throw new Error();
      let encodedPayload;
      if (/^crewlink:\/\/v1\/[A-Za-z0-9_-]+$/.test(code)) encodedPayload = code.slice('crewlink://v1/'.length);
      else {
        const url = new URL(code);
        if (!code.startsWith('https://') || url.protocol !== 'https:' || !url.hostname || url.username || url.password || url.search || url.hash) throw new Error();
        encodedPayload = url.pathname.match(/\/join\/([A-Za-z0-9_-]+)$/)?.[1];
      }
      if (!encodedPayload) throw new Error();
      const bytes = Buffer.from(encodedPayload, 'base64url');
      if (bytes.toString('base64url') !== encodedPayload) throw new Error();
      const p = JSON.parse(bytes.toString('utf8'));
      id(p.id);
      if (!['project_group', 'peer_dm'].includes(p.kind) || !/^[a-f0-9]{64}$/.test(p.nodeId) || !/^[a-f0-9]{64}$/.test(p.secret)
        || typeof p.label !== 'string' || !p.label.trim() || p.label.length > 120 || typeof p.hostLabel !== 'string' || !p.hostLabel.trim() || p.hostLabel.length > 120) throw new Error();
      if (p.transportChannel !== undefined && !['p2p', 'domain_with_p2p_fallback'].includes(p.transportChannel)) throw new Error();
      if (p.allowBrowserGuestFallback !== undefined && typeof p.allowBrowserGuestFallback !== 'boolean') throw new Error();
      if (p.p2pFallback !== undefined && (p.p2pFallback?.protocol !== 'crewlink://v1' || p.p2pFallback.nodeId !== p.nodeId)) throw new Error();
      if (p.ticket !== undefined && (typeof p.ticket !== 'string' || !/^endpoint[a-z0-9]+$/.test(p.ticket))) throw new Error();
      if (p.historyScope !== undefined && !HISTORY_SCOPES.includes(p.historyScope)) throw new Error();
      if (p.shareHistory !== undefined && typeof p.shareHistory !== 'boolean') throw new Error();
      if (p.kind === 'project_group' && p.allowExternalDownload === undefined) p.allowExternalDownload = false;
      this.#validateLinkGrant(p); return p;
    } catch { throw new CrewLinkError('link/invalid-code'); }
  }
  #validateBrought(ids) {
    if (!Array.isArray(ids) || ids.length > 100 || new Set(ids).size !== ids.length ||
        ids.some(key => typeof key !== 'string' || this.getEmployee(key)?.status !== 'active'))
      throw new CrewLinkError('link/invalid-employees');
  }
  #hostRoster(project, grant) {
    const node = this.#nodeIdentity.nodeId;
    return this.#redactPartner(project.members.flatMap(({ principalId, role }) => {
      if (principalId === project.ownerPrincipalId)
        return [{ principalId:'human:' + node, ...publicMember(this.getUserProfile(),'owner') }];
      if (!principalId.startsWith('local:')) return [];
      const key = principalId.slice(6), employee = this.getEmployee(key);
      return employee?.status === 'active' ? [{ principalId:`peer:${node}:${key}`,
        ...publicMember(employee,role,canAssign(grant.accessLevel)) }] : [];
    }));
  }
  #safeRoster(members, nodeId, grant) {
    if (!Array.isArray(members) || !members.length || new Set(members.map(m => m.principalId)).size !== members.length ||
        !members.some(m => m.principalId === 'human:' + nodeId)) throw new CrewLinkError('link/invalid-roster');
    return members.map(m => {
      const principalId = id(m.principalId), owner = principalId === 'human:' + nodeId;
      if (!owner && (!principalId.startsWith('peer:' + nodeId + ':') || m.role === 'owner'))
        throw new CrewLinkError('link/invalid-roster');
      return { principalId, ...publicMember(m,owner ? 'owner' : m.role,canAssign(grant.accessLevel) && m.assignable) };
    });
  }
  #replaceRoster(room, ids, members) {
    room.members = [{ principalId:room.ownerPrincipalId, role:'member' }, ...members,
      ...ids.map(key => ({ principalId:'local:' + key, role:'executor' }))];
    // Display-only records are never local employees or principals with local tools.
    room.grants = {};
  }
  invitePayload(code, actor) { requireOwner(actor); return this.#parseInvite(code); }
  previewInvite(inviteCode, actor) {
    requireOwner(actor);
    const p = this.#parseInvite(inviteCode);
    const local = p.nodeId === this.#nodeIdentity?.nodeId;
    const link = local ? this.#getLink('outgoing_links', p.id) : null;
    if (local && (link?.status !== 'active' || !isDeepStrictEqual(this.#parseInvite(link.inviteCode),p)))
      throw new CrewLinkError('link/invite-unavailable');
    const project = link?.projectId && this.getProject(link.projectId);
    if (link?.projectId && project?.status !== 'active') throw new CrewLinkError('project/archived');
    const grant = normalizeExternalGrant(link ?? p);
    return { kind:p.kind, label:publicText(p.label), hostLabel:publicText(local ? this.getUserProfile().displayName : p.hostLabel),
      ...grant, ...historyFields(link ?? p),
      members:project ? this.#hostRoster(project,grant) : p.members ? this.#safeRoster(p.members,p.nodeId,grant) : [] };
  }
  #announce(project, names, actor) {
    if (!names.length) return;
    this.appendMessage({ roomId:project.id, role:'system', systemEvent:'member_joined', authorPrincipalId:'system',
      text:names.map(publicText).join('、') + ' 加入了群聊', visibilityScope:'room_public',
      audience:project.members.map(m => m.principalId) },actor);
  }
  #copyPublic(m, room, authorPrincipalId, grant, actor, messageId) {
    const system = m.systemEvent === 'member_joined';
    const safe = system ? {text:publicText(m.text)} : publicMessage(m);
    if (!safe || (messageId && this.getMessage(messageId))) return;
    const attachments = [], lines = [safe.text];
    for (const file of system ? [] : m.attachments ?? []) {
      const meta = publicMessage({...m,text:'',attachments:[file]})?.attachments[0];
      if (!meta) continue;
      if (this.#mirrorAttachment && (!room.joinedLinkId || (grant.allowExternalDownload && grant.fileGrant !== 'chat_only'))) {
        try {
          const copy = this.#mirrorAttachment(m.roomId,room.id,file.id);
          if (copy) {
            // Project the verified room reference, never the sender's retained text or OCR.
            attachments.push({...fieldsOf(copy,'id roomId size kind sha256 mime extractionStatus'),name:this.#redactPartner(meta.name)});
            continue;
          }
        } catch { /* A legacy file may be absent. Keep the public message and its label. */ }
      }
      if (this.#mirrorAttachment) {
        attachments.push({id:randomUUID(),name:this.#redactPartner(meta.name),size:meta.size,kind:'file',
          transferStatus:room.joinedLinkId && (!grant.allowExternalDownload || grant.fileGrant === 'chat_only') ? 'restricted' : 'unavailable'});
      } else lines.push('附件 · ' + meta.name);
    }
    return this.appendMessage({ roomId:room.id, messageId, role:m.role, systemEvent:m.systemEvent, attachments,
      ...(attachments.some(a=>a.transferStatus==='restricted') && {localMirrorSource:m.messageId}),
      text:this.#redactPartner(lines.filter(Boolean).join('\n')), authorPrincipalId, authorLabel:this.#redactPartner(publicText(m.authorLabel)),
      audience:room.members.map(row => row.principalId), visibilityScope:'room_public', linkMirror:Boolean(room.joinedLinkId) },actor);
  }
  // A local preview can outlive a download ban. Bind the same message to
  // fresh room references only after rechecking its original host audience.
  #restoreLocalFiles(host,joined,peer) {
    if (!this.#mirrorAttachment || joined.connectionStatus !== 'local_preview') return;
    const rows = this.#db.prepare(`SELECT message_id,data FROM messages WHERE room_id=?
      AND json_extract(data,'$.localMirrorSource') IS NOT NULL`).all(joined.roomId);
    for (const row of rows) {
      const message = JSON.parse(row.data);
      const source = this.getMessage(message.localMirrorSource);
      if (message.localMirror !== joined.id || source?.roomId !== host.id || source.seq <= joined.joinedSeq ||
          !source.audience.includes(peer.principalId) || !publicMessage(source) ||
          source.attachments.length !== message.attachments.length ||
          !host.members.some(m=>m.principalId===source.authorPrincipalId)) continue;
      const files = message.attachments.map((file,index) => {
        if (file.transferStatus !== 'restricted') return file;
        try {
          const copy = this.#mirrorAttachment(host.id,joined.roomId,source.attachments[index].id);
          return {...fieldsOf(copy,'id roomId size kind sha256 mime extractionStatus'),name:file.name};
        } catch { return {...file,transferStatus:'unavailable'}; }
      });
      const json = JSON.stringify(files);
      this.#db.prepare(`UPDATE messages SET data=json_remove(json_set(data,'$.attachments',json(?)),'$.localMirrorSource'),
        attachments_json=?,attachment_text=? WHERE message_id=? AND room_id=?`)
        .run(json,json,attachmentText(files),row.message_id,joined.roomId);
    }
  }
  #mirrorAttachment;
  setPartnerAttachmentMirror(copy, actor) { requireOwner(actor); this.#mirrorAttachment = copy; }
  #redactPartner = text => text;
  setPartnerRedactor(redact, actor) { requireOwner(actor); this.#redactPartner = redact; }
  #mirrorLocal(project, m) {
    if (!project.ownerPrincipalId.startsWith('local-owner:')) return;
    const actor = {kind:'local-owner', callerId:project.ownerPrincipalId.slice('local-owner:'.length)};
    if (project.joinedLinkId) {
      const joined = this.#getLink('joined_links',project.joinedLinkId);
      if (!joined?.outgoingLinkId || !this.capabilities(project.id,m.authorPrincipalId).canChat) return;
      const link = this.#getLink('outgoing_links',joined.outgoingLinkId);
      const peer = link?.joinedPeersJson.find(p => p.joinedLinkId === joined.id);
      const principal = m.authorPrincipalId === project.ownerPrincipalId ? peer?.principalId :
        peer?.employees.find(e => 'local:' + e.employeeId === m.authorPrincipalId)?.principalId;
      if (!principal || !this.capabilities(link.projectId,principal).canChat || !m.audience.includes('human:' + joined.hostNodeId)) return;
      return this.#copyPublic(m,this.getProject(link.projectId),principal,joined,actor);
    }
    if (!project.members.some(m => m.principalId.startsWith('human:'))) return;
    for (const link of this.listOutgoingLinks(actor)) {
      if (link.projectId !== project.id || link.status !== 'active') continue;
      for (const peer of link.joinedPeersJson) {
        if (!peer.joinedLinkId || !m.audience.includes(peer.principalId) || !project.grants[peer.principalId] ||
            peer.principalId === m.authorPrincipalId || peer.employees.some(e => e.principalId === m.authorPrincipalId)) continue;
        const joined = this.#getLink('joined_links',peer.joinedLinkId);
        if (joined?.outgoingLinkId !== link.id || joined.connectionStatus !== 'local_preview') continue;
        this.#copyFromHost(m,joined,actor);
      }
    }
  }
  #copyFromHost(m, joined, actor, messageId) {
    const room = this.getProject(joined.roomId);
    if (room?.status !== 'active') return;
    const principal = m.systemEvent ? 'system' : m.authorPrincipalId.startsWith('local:') ?
      'peer:' + joined.hostNodeId + ':' + m.authorPrincipalId.slice(6) :
      /^(peer|human):/.test(m.authorPrincipalId) ? m.authorPrincipalId : 'human:' + joined.hostNodeId;
    this.#copyPublic(m,room,principal,joined,actor,messageId);
  }
  clearRemoteHistory(linkId,actor,projectId) {
    requireOwner(actor);
    const link = this.#getLink('joined_links',linkId);
    if (link || projectId) this.#db.prepare("DELETE FROM messages WHERE room_id=? AND instr(message_id,?)=1")
      .run(link?.roomId ?? projectId,'partner:history:' + linkId + ':');
  }
  #historyEligible(message, project) {
    if (!isPublicHistory(message, project)) return false;
    const author = message.authorPrincipalId;
    return author === project.ownerPrincipalId || (project.members.some(m => m.principalId === author) &&
      (author.startsWith('local:') ? this.getEmployee(author.slice(6))?.status === 'active' : Boolean(project.grants[author])));
  }
  // Use the room + sequence index in reverse. Count only deliverable messages,
  // then use the same exclusive cursor for local copies and transport pages.
  recentHistoryAfter(project, joinedSeq, grant) {
    const query = this.#db.prepare('SELECT seq,data FROM messages WHERE room_id=? AND seq<=? ORDER BY seq DESC');
    let after = joinedSeq, count = 0;
    for (const row of query.iterate(project.id, joinedSeq)) {
      const message = this.#message(row);
      if (!this.#historyEligible(message, project) || !publicMessage(message, grant)) continue;
      after = row.seq - 1;
      if (++count === 30) break;
    }
    return after;
  }
  #syncHistory(host, joined, actor) {
    this.clearRemoteHistory(joined.id, actor);
    if (!joined.shareHistory) return;
    const after = joined.historyScope === 'recent_30' ? this.recentHistoryAfter(host, joined.joinedSeq, joined) : 0;
    const query = this.#db.prepare('SELECT seq,data FROM messages WHERE room_id=? AND seq>? AND seq<=? ORDER BY seq');
    for (const row of query.iterate(host.id,after,joined.joinedSeq)) {
      const m = this.#message(row);
      if (this.#historyEligible(m,host)) this.#copyFromHost(m,joined,actor,`partner:history:${joined.id}:${m.seq}`);
    }
  }
  setBroughtEmployees({linkId,employeeIds},actor) {
    requireOwner(actor);
    const joined = this.#getLink('joined_links',linkId);
    if (!joined?.outgoingLinkId || joined.kind !== 'project_group') throw new CrewLinkError('link/invite-unavailable');
    return this.#changeInvite(joined.outgoingLinkId,actor,link => {
      const peer = link.joinedPeersJson.find(p => p.joinedLinkId === linkId);
      const host = this.getProject(link.projectId), current = this.#getLink('joined_links',linkId);
      if (link.status !== 'active' || !peer || !current || host.status !== 'active' || !host.grants[peer.principalId])
        throw new CrewLinkError('link/invite-unavailable');
      this.#validateBrought(employeeIds);
      const previous = new Set(peer.employees.map(e => e.principalId));
      const room = this.getProject(current.roomId);
      this.#replaceRoster(room,employeeIds,this.#hostRoster(host,current));
      this.#put('projects',room,actor);
      host.members = host.members.filter(m => !previous.has(m.principalId));
      for (const key of previous) delete host.grants[key];
      peer.employees = employeeIds.map(employeeId => {
        const principalId = `peer:${peer.nodeId}:${employeeId}`;
        host.members.push({principalId,role:'member'});
        host.grants[principalId] = {...host.grants[peer.principalId]};
        return {employeeId,principalId,...publicMember(this.getEmployee(employeeId),'member')};
      });
      this.#put('projects',host,actor);
      this.#putLink('outgoing_links',link,actor);
      const result = this.#putLink('joined_links',{...current,broughtEmployeeIdsJson:employeeIds},actor);
      this.#announce(host,peer.employees.filter(e => !previous.has(e.principalId)).map(e => e.name),actor);
      return result;
    });
  }
  // Only the authenticated transport calls these methods. No renderer-supplied
  // project, peer identity, employee metadata or grant is trusted here.
  bindRemotePeer(inviteId, {id:peerId,nodeId,label,employees}, actor) {
    return this.#changeInvite(inviteId,actor,link => {
      const principalId = 'human:' + nodeId, host = this.getProject(link.projectId);
      if (link.status !== 'active' || !host?.grants[principalId]) throw new CrewLinkError('link/invite-unavailable');
      const peer = {id:peerId,nodeId,principalId,label:publicText(label),employees:employees.map(e => ({
        employeeId:e.id,principalId:`peer:${nodeId}:${e.id}`,...publicMember(e,'member')
      }))};
      const previous = link.joinedPeersJson.find(p => p.nodeId === nodeId);
      if (previous && previous.id !== peerId) throw new CrewLinkError('link/invite-unavailable');
      if (!previous) host.grants[principalId] = normalizeExternalGrant(link);
      for (const employee of peer.employees) {
        if (!host.members.some(m => m.principalId === employee.principalId)) throw new CrewLinkError('auth/not-member');
        host.grants[employee.principalId] = {...host.grants[principalId]};
      }
      this.#put('projects',host,actor);
      link.joinedPeersJson = [...link.joinedPeersJson.filter(p => p.nodeId !== nodeId),peer];
      this.#putLink('outgoing_links',link,actor);
    });
  }
  unbindRemotePeer(inviteId,nodeId,actor) {
    return this.#changeInvite(inviteId,actor,link => {
      link.joinedPeersJson = link.joinedPeersJson.filter(p => p.nodeId !== nodeId);
      this.#putLink('outgoing_links',link,actor);
    });
  }
  createRemoteRoom({id:linkId,payload,employeeIds},actor) {
    requireOwner(actor);
    this.#validateBrought(employeeIds);
    return transaction(this.#db,() => {
      const room = this.createProject({name:publicText(payload.label),memberIds:employeeIds},actor);
      this.#put('projects',{...room,joinedLinkId:linkId},actor);
      return this.#putLink('joined_links',{id:linkId,kind:'project_group',roomId:room.id,
        hostLabel:publicText(payload.hostLabel),hostNodeId:payload.nodeId,title:room.name,
        ...normalizeExternalGrant({accessLevel:'read_only'}),broughtEmployeeIdsJson:employeeIds,
        connectionStatus:'syncing',transportChannel:payload.transportChannel ?? 'p2p',allowBrowserGuestFallback:false,
        createdAt:Date.now(),sourceInviteId:payload.id,peerNodeId:this.#nodeIdentity.nodeId},actor);
    });
  }
  syncRemoteRoom(linkId,patch,actor) {
    requireOwner(actor);
    const link = this.#getLink('joined_links',linkId);
    if (!link || link.outgoingLinkId || link.kind !== 'project_group') throw new CrewLinkError('link/invite-unavailable');
    const room = this.getProject(link.roomId);
    if (room?.status !== 'active' || room.joinedLinkId !== linkId) throw new CrewLinkError('link/invite-unavailable');
    const next = {...link,connectionStatus:patch.connectionStatus ?? link.connectionStatus};
    if (patch.members) {
      const ids = patch.employeeIds ?? link.broughtEmployeeIdsJson;
      this.#validateBrought(ids);
      Object.assign(next, normalizeExternalGrant(patch), historyFields(patch), {broughtEmployeeIdsJson:ids});
      this.#replaceRoster(room,ids,this.#safeRoster(patch.members,link.hostNodeId,next));
      const seen = new Set(room.members.map(m=>m.principalId));
      for (const peer of patch.peers ?? []) {
        const key = id(peer.principalId);
        if (seen.has(key) || !/^(human|peer):[a-f0-9]{64}$/.test(key)) throw new CrewLinkError('link/invalid-roster');
        seen.add(key);
        room.members.push({principalId:key,...publicMember(peer,'member',false)});
      }
    }
    this.#put('projects',room,actor);
    return this.#putLink('joined_links',next,actor);
  }
  joinByCode({ inviteCode, broughtEmployeeIds = [] }, actor) {
    requireOwner(actor);
    if (!this.#nodeIdentity) throw new CrewLinkError('link/node-identity-required');
    const payload = this.#parseInvite(inviteCode);
    this.#validateBrought(broughtEmployeeIds);
    const local = payload.nodeId === this.#nodeIdentity.nodeId;
    const initial = local ? this.#getLink('outgoing_links', payload.id) : null;
    const queueKey = initial?.projectId ?? `link:${payload.id}`;
    return this.serializer.run(queueKey, () => transaction(this.#db, () => {
      const outgoing = local ? this.#getLink('outgoing_links', payload.id) : null;
      // The wrapper may change between HTTPS and the P2P URI; the capability payload must not.
      if (local && (!outgoing || outgoing.status !== 'active' || !isDeepStrictEqual(this.#parseInvite(outgoing.inviteCode), payload))) throw new CrewLinkError('link/invite-unavailable');
      const host = outgoing?.projectId ? this.getProject(outgoing.projectId) : null;
      if (outgoing?.projectId && host?.status !== 'active') throw new CrewLinkError('project/archived');
      const existing = this.listJoinedLinks(actor).find(x => x.hostNodeId === payload.nodeId && x.sourceInviteId === payload.id);
      if (existing) return existing;
      if (outgoing?.kind === 'peer_dm' && outgoing.joinedPeersJson.length) throw new CrewLinkError('link/dm-already-joined');
      const joinedId = randomUUID();
      // A separate virtual peer identity enables a real local permission round-trip without impersonating the owner.
      const peerNodeId = local ? createHash('sha256').update(`${payload.nodeId}:${joinedId}`).digest('hex') : null;
      const room = payload.kind === 'peer_dm' ? this.#newPeerDm(payload.label, actor, { joinedLinkId: joinedId, hostNodeId: payload.nodeId })
        : this.createProject({ name: payload.label }, actor);
      if (payload.kind === 'project_group') {
        this.#validateBrought(broughtEmployeeIds);
        room.joinedLinkId = joinedId;
        this.#replaceRoster(room, broughtEmployeeIds, host ? this.#hostRoster(host, outgoing) : this.previewInvite(inviteCode,actor).members);
        this.#put('projects', room, actor);
      }
      const joined = this.#putLink('joined_links', { id: joinedId, kind: payload.kind, roomId: room.id, hostLabel: payload.hostLabel,
        hostNodeId: payload.nodeId, title: payload.label, accessLevel: outgoing?.accessLevel ?? normalizeExternalGrant(payload).accessLevel, fileGrant: outgoing?.fileGrant ?? payload.fileGrant,
        allowExternalDownload: outgoing?.allowExternalDownload ?? payload.allowExternalDownload, broughtEmployeeIdsJson: [...broughtEmployeeIds],
        ...historyFields(outgoing ?? payload), joinedSeq:host ? this.latestMessageSeq(host.id) : 0,
        connectionStatus: 'local_preview', transportChannel: outgoing?.transportChannel ?? payload.transportChannel ?? 'p2p', allowBrowserGuestFallback: outgoing?.allowBrowserGuestFallback ?? payload.allowBrowserGuestFallback ?? false,
        createdAt: Date.now(), outgoingLinkId: outgoing?.id ?? null, peerNodeId, sourceInviteId: payload.id }, actor);
      if (outgoing) {
        const employees = broughtEmployeeIds.map(key => ({ employeeId:key, ...publicMember(this.getEmployee(key),'member'), principalId:`peer:${peerNodeId}:${key}` }));
        const peer = { id: joinedId, nodeId: peerNodeId, principalId: `human:${peerNodeId}`, label: this.getUserProfile().displayName, employees, joinedLinkId: joinedId };
        outgoing.joinedPeersJson.push(peer); this.#putLink('outgoing_links', outgoing, actor);
        if (host) {
          for (const principalId of [peer.principalId, ...employees.map(x => x.principalId)]) {
            host.members.push({ principalId, role: 'member' });
            host.grants[principalId] = normalizeExternalGrant(outgoing);
          }
          this.#put('projects', host, actor);
          if (joined.shareHistory) this.#syncHistory(host, joined, actor);
          this.#announce(host, [peer.label, ...employees.map(e => e.name)], actor);
        }
      }
      return joined;
    }));
  }
  #changeInvite(linkId, actor, change) {
    requireOwner(actor); const link = this.#getLink('outgoing_links', linkId);
    if (!link) throw new CrewLinkError('link/not-found');
    return this.serializer.run(link.projectId ?? `link:${linkId}`, () => transaction(this.#db, () => change(this.#getLink('outgoing_links', linkId))));
  }
  updateInviteGrant({ linkId, ...patch }, actor) {
    return this.#changeInvite(linkId, actor, link => {
      if (link.status !== 'active') throw new CrewLinkError('link/invite-unavailable');
      const project = link.projectId ? this.getProject(link.projectId) : null;
      if (link.projectId && project?.status !== 'active') throw new CrewLinkError('project/archived');
      if (!project || project.joinedLinkId || project.ownerPrincipalId !== principalOf(actor)) throw new CrewLinkError('auth/project-owner-required');
      const hasHistory = patch.historyScope !== undefined || patch.shareHistory !== undefined;
      const history = historyFields(hasHistory ? patch : link);
      const historyOnly = hasHistory && (patch.accessLevel ?? link.accessLevel) === link.accessLevel;
      patch = { accessLevel: patch.accessLevel ?? link.accessLevel, allowExternalDownload: project.allowExternalDownload };
      const grant = patchExternalGrant(link, patch);
      for (const peer of link.joinedPeersJson) {
        for (const principal of [peer.principalId, ...peer.employees.map(x => x.principalId)]) {
          if (!historyOnly && project.members.some(x => x.principalId === principal)) project.grants[principal] = patchExternalGrant(project.grants[principal], patch);
        }
        const joined = peer.joinedLinkId && this.#getLink('joined_links', peer.joinedLinkId);
        if (joined) {
          const updated = this.#putLink('joined_links', { ...joined, ...history, ...(project.grants[peer.principalId] ?? patchExternalGrant(joined, patch)) }, actor);
          if (history.historyScope !== joined.historyScope) this.#syncHistory(project, updated, actor);
        }
      }
      if (project) this.#put('projects', project, actor);
      return this.#putLink('outgoing_links', { ...link, ...grant, ...history }, actor);
    });
  }
  #disconnectPeer(link, peer, actor) {
    if (link.projectId) {
      const project = this.getProject(link.projectId);
      const principals = new Set([peer.principalId, ...peer.employees.map(x => x.principalId)]);
      project.members = project.members.filter(x => !principals.has(x.principalId));
      for (const principal of principals) delete project.grants[principal];
      this.#put('projects', project, actor);
    }
    const joined = peer.joinedLinkId && this.#getLink('joined_links', peer.joinedLinkId);
    if (joined) {
      this.clearRemoteHistory(joined.id,actor);
      this.#putLink('joined_links', { ...joined, connectionStatus: 'offline', fileGrant: 'chat_only', allowExternalDownload: false }, actor);
      this.#closeJoinedRoom(joined, actor);
    }
    link.joinedPeersJson = link.joinedPeersJson.filter(x => x.id !== peer.id);
  }
  #closeJoinedRoom(joined, actor) {
    const table = joined.kind === 'peer_dm' ? 'peer_dms' : 'projects', room = this.#get(table, joined.roomId);
    if (room) this.#put(table, { ...room, status: joined.kind === 'peer_dm' ? 'closed' : 'archived' }, actor);
  }
  revokeInvite({ linkId }, actor) {
    return this.#changeInvite(linkId, actor, link => {
      for (const peer of [...link.joinedPeersJson]) this.#disconnectPeer(link, peer, actor);
      if (link.dmRoomId) this.#put('peer_dms', { ...this.getPeerDm(link.dmRoomId, actor), status: 'closed' }, actor);
      return this.#putLink('outgoing_links', { ...link, status: 'revoked' }, actor);
    }).then(result => this.#afterRevocation(result));
  }
  removePeer({ linkId, peerId }, actor) {
    return this.#changeInvite(linkId, actor, link => {
      const peer = link.joinedPeersJson.find(x => x.id === peerId || x.nodeId === peerId);
      if (!peer) throw new CrewLinkError('link/peer-not-found');
      this.#disconnectPeer(link, peer, actor); return this.#putLink('outgoing_links', link, actor);
    }).then(result => this.#afterRevocation(result));
  }
  leaveJoined({ linkId }, actor) {
    requireOwner(actor); const joined = this.#getLink('joined_links', linkId);
    if (!joined) throw new CrewLinkError('link/not-found');
    const outgoing = joined.outgoingLinkId ? this.#getLink('outgoing_links', joined.outgoingLinkId) : null;
    return this.serializer.run(outgoing?.projectId ?? `link:${outgoing?.id ?? linkId}`, () => transaction(this.#db, () => {
      const current = outgoing ? this.#getLink('outgoing_links', outgoing.id) : null;
      const peer = current?.joinedPeersJson.find(x => x.joinedLinkId === linkId);
      if (peer) { this.#disconnectPeer(current, peer, actor); this.#putLink('outgoing_links', current, actor); }
      this.clearRemoteHistory(joined.id,actor);
      this.#closeJoinedRoom(joined, actor);
      this.#db.prepare('DELETE FROM joined_links WHERE id=?').run(linkId);
      return { left: true, roomId: joined.roomId };
    }));
  }
  sendPeerMessage({ roomId, text, triggerMessageId, attachments = [], replyTo = null, forwarded }, actor) {
    requireOwner(actor); const room = this.getPeerDm(roomId, actor);
    if (!room || room.ownerPrincipalId !== principalOf(actor) || room.status !== 'active') throw new CrewLinkError('chat/room-unavailable');
    if (typeof text !== 'string' || (!text.trim() && !attachments.length)) throw new TypeError('Invalid message');
    const joined = room.joinedLinkId ? this.#getLink('joined_links', room.joinedLinkId) : null;
    const outgoing = this.#getLink('outgoing_links', room.outgoingLinkId ?? joined?.outgoingLinkId ?? 'missing');
    if (room.joinedLinkId && (!joined || joined.connectionStatus === 'offline')) throw new CrewLinkError('chat/room-unavailable');
    if (joined && !canPost(joined.accessLevel)) throw new CrewLinkError('auth/chat-denied');
    if (outgoing?.status === 'revoked') throw new CrewLinkError('chat/room-unavailable');
    const old = triggerMessageId ? this.getMessage(triggerMessageId) : null;
    if (old) {
      if (old.roomId !== roomId || old.text !== text || old.authorPrincipalId !== principalOf(actor)) throw new CrewLinkError('message/trigger-conflict');
      return { message: old, delivery: 'local_preview', mirroredMessages: [] };
    }
    return transaction(this.#db, () => {
      const input = { text, attachments, replyTo, forwarded, role: 'user', visibilityScope: 'room_public', audience: [principalOf(actor)], authorLabel: this.getUserProfile().displayName };
      const message = this.appendMessage({ ...input, roomId, messageId: triggerMessageId }, actor), mirroredMessages = [];
      if (outgoing) {
        const peer = outgoing.joinedPeersJson[0];
        const target = joined ? outgoing.dmRoomId : peer ? this.#getLink('joined_links', peer.joinedLinkId)?.roomId : null;
        if (target && this.getPeerDm(target, actor)?.status === 'active') mirroredMessages.push(this.appendMessage({ ...input, replyTo: null, roomId: target,
          authorPrincipalId: joined ? peer.principalId : `human:${this.#nodeIdentity.nodeId}` }, actor));
      }
      return { message, delivery: 'local_preview', mirroredMessages };
    });
  }
  // Keep private answers out of shared message payloads, forwards and model history.
  // Save on acceptance so even a stopped run has a receipt on its trigger message.
  recordChoices(roomId, sourceId, origin, answers, actor) {
    requireOwner(actor);
    this.#db.prepare(`INSERT INTO choice_receipts(message_id, question_count, answers)
      SELECT message_id, ?, ? FROM messages WHERE room_id=? AND message_id IN (?,?)
      ORDER BY message_id=? DESC LIMIT 1`).run(answers.length, JSON.stringify(answers), roomId, sourceId, origin, sourceId);
    this.#hasChoices = true;
  }
  #hasChoices;
  markChoices(messages, actor) {
    requireOwner(actor);
    this.#hasChoices ??= Boolean(this.#db.prepare('SELECT 1 FROM choice_receipts LIMIT 1').get());
    if (!this.#hasChoices || !messages.length) return;
    const byId = new Map(messages.map(row => [row.messageId, row]));
    const rows = this.#db.prepare(`SELECT message_id, sum(question_count) AS count
      FROM choice_receipts WHERE message_id IN (SELECT value FROM json_each(?)) GROUP BY message_id`);
    for (const row of rows.iterate(JSON.stringify([...byId.keys()]))) byId.get(row.message_id).choiceCount = row.count;
  }
  submittedChoices(messageId, actor) {
    requireOwner(actor);
    return this.#db.prepare('SELECT answers FROM choice_receipts WHERE message_id=? ORDER BY rowid')
      .all(messageId).flatMap(row => JSON.parse(row.answers));
  }
  #message(row) {
    const message = { attachments: [], replyTo: null, process: [], runId: null, ...JSON.parse(row.data), seq: row.seq };
    if (message.localMirror && message.attachments.length) {
      const link = this.#getLink('joined_links',message.localMirror);
      if (!link?.allowExternalDownload || link.fileGrant === 'chat_only' || link.connectionStatus !== 'local_preview')
        message.attachments = message.attachments.map(({id,name,size}) => ({id,name,size,kind:'file',transferStatus:'restricted'}));
      delete message.localMirror;
      delete message.localMirrorSource;
    }
    return message;
  }
  getMessage(messageId) { const row = this.#db.prepare('SELECT seq,data FROM messages WHERE message_id=?').get(id(messageId)); return row ? this.#message(row) : null; }
  replyForRun(roomId,runId) {
    const row=this.#db.prepare(`SELECT seq,data FROM messages WHERE room_id=? AND json_extract(data,'$.runId')=?
      AND json_extract(data,'$.role')='assistant' ORDER BY seq DESC LIMIT 1`).get(id(roomId),id(runId));
    return row ? this.#message(row) : null;
  }
  latestMessageSequence() {
    return this.#db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM messages').get().seq;
  }
  memoryHead(roomId, actor) {
    requireOwner(actor);
    return this.#db.prepare("SELECT seq, json_extract(data,'$.createdAt') AS createdAt FROM messages WHERE room_id=? ORDER BY seq DESC LIMIT 1").get(id(roomId));
  }
  memoryPage(roomId, after, through, since, actor) {
    requireOwner(actor);
    // Fetch only the public transcript. Never hydrate tools, files, private
    // answers, quoted text or reasoning for the extraction request.
    return this.#db.prepare(`SELECT seq, message_id AS id, data->>'$.originMessageId' AS origin,
        data->>'$.text' AS text, data->>'$.role' AS role,
        data->>'$.authorPrincipalId' AS author, data->>'$.audience' AS audience
      FROM messages WHERE room_id=? AND seq>? AND seq<=? AND data->>'$.createdAt'>=?
        AND data->>'$.visibilityScope'='room_public'
        AND NOT coalesce(data->>'$.external',0) AND NOT coalesce(data->>'$.forwarded',0)
        AND NOT coalesce(data->>'$.partnerAssignment',0)
      ORDER BY seq LIMIT 64`).all(id(roomId), after, through, since);
  }
  latestMessageSeq(roomId) {
    return this.#db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM messages WHERE room_id=?').get(id(roomId)).seq;
  }
  messagesAfter(roomId, after, limit=32) {
    if (!Number.isSafeInteger(after) || after<0 || !Number.isInteger(limit) || limit<1 || limit>500) throw new TypeError('Invalid message range');
    return this.#db.prepare('SELECT seq,data FROM messages WHERE room_id=? AND seq>? ORDER BY seq LIMIT ?')
      .all(id(roomId),after,limit).map(row=>this.#message(row));
  }
  readCursors(actor) {
    requireOwner(actor);
    return new Map(this.#db.prepare('SELECT room_id,seq FROM read_cursors').all().map(row=>[row.room_id,row.seq]));
  }
  markRead(roomId, messageId, actor) {
    requireOwner(actor);
    const [message] = this.getProject(roomId)?.status === 'active'
      ? this.visibleMessages(roomId, actor, messageId) : this.listMessages(roomId, messageId);
    if (!message?.audience.includes(principalOf(actor))) throw new CrewLinkError('chat/message-unavailable');
    return this.#db.prepare(`INSERT INTO read_cursors VALUES(?,?)
      ON CONFLICT(room_id) DO UPDATE SET seq=max(seq,excluded.seq) RETURNING seq`).get(roomId,message.seq).seq;
  }
  *ownerMessagesNewest(roomId, actor, senderId, {before=Number.MAX_SAFE_INTEGER,after=0,ascending=false} = {}) {
    requireOwner(actor);
    const principal = principalOf(actor), project = this.getProject(roomId);
    if (project?.joinedLinkId && project.status !== 'active') return;
    const cap = project?.status === 'active' && this.capabilities(roomId,actor);
    const rows = this.#db.prepare(`SELECT seq,data FROM messages WHERE room_id=? AND seq<? AND seq>?
      ${senderId ? "AND json_extract(data,'$.authorPrincipalId')=?" : ''} ORDER BY seq ${ascending?'ASC':'DESC'}`)
      .iterate(id(roomId),before,after,...(senderId?[senderId]:[]));
    for (const row of rows) {
      const message = this.#message(row);
      if (!message.audience.includes(principal)) continue;
      if (cap && !filterVisibleItems([{ ...message, visibility: message.visibilityScope }], cap).length) continue;
      yield message;
    }
  }
  *ownerSearchMessages({ roomId, allRooms, senderId, cursor = Number.MAX_SAFE_INTEGER }, actor) {
    requireOwner(actor);
    const owner = principalOf(actor);
    // seq is a workspace-wide SQLite primary key. Seek directly into older rows even
    // if another room receives new messages while the user is paging through hits.
    if (!allRooms) return yield* this.ownerMessagesNewest(roomId, actor, senderId, { before:cursor });
    const rooms = new Set([
      ...this.listEmployees().map(employee => `private:${owner}:${employee.id}`),
      ...this.listProjects().filter(p => p.status === 'active' && p.ownerPrincipalId === owner).map(p => p.id),
      ...this.listPeerDms(actor).filter(p => p.ownerPrincipalId === owner).map(p => p.id),
    ]);
    const rows = this.#db.prepare(`SELECT room_id,seq,data FROM messages WHERE seq<?
      ${senderId ? "AND json_extract(data,'$.authorPrincipalId')=?" : ''} ORDER BY seq DESC`)
      .iterate(cursor,...(senderId ? [senderId] : []));
    const caps = new Map();
    for (const row of rows) {
      if (!rooms.has(row.room_id)) continue;
      const message = this.#message(row);
      if (!message.audience.includes(owner)) continue;
      if (!caps.has(row.room_id)) caps.set(row.room_id, this.getProject(row.room_id)?.status === 'active' && this.capabilities(row.room_id, actor));
      const cap = caps.get(row.room_id);
      if (cap && !filterVisibleItems([{ ...message, visibility: message.visibilityScope }], cap).length) continue;
      yield message;
    }
  }
  *ownerReceipts(roomId, actor, since) {
    const owner=principalOf(requireOwner(actor));
    const project=this.getProject(roomId);
    const cap=project && this.capabilities(roomId,actor);
    const query=this.#db.prepare(`SELECT seq,data FROM messages WHERE room_id=?
      AND json_extract(data,'$.createdAt')>=? AND json_extract(data,'$.role')='assistant'
      AND (process_json LIKE '%fileReceipt%' OR process_json LIKE '%create_deliverable%') ORDER BY seq DESC`);
    for (const row of query.iterate(id(roomId),since)) {
      const message=this.#message(row);
      if (!message.audience.includes(owner)) continue;
      if (cap && !filterVisibleItems([{...message,visibility:message.visibilityScope}],cap).length) continue;
      yield message;
    }
  }
  latestOwnerMessage(roomId, actor) {
    requireOwner(actor);
    const project = this.getProject(roomId);
    if (project && (project.ownerPrincipalId !== principalOf(actor) || project.status !== 'active')) return null;
    for (const message of this.ownerMessagesNewest(roomId,actor)) {
      if (message.text || message.attachments?.length) return message;
    }
    return null;
  }
  listMessages(roomId, messageId) {
    if (messageId !== undefined) {
      const message = this.getMessage(messageId);
      return message?.roomId === roomId ? [message] : [];
    }
    return this.#db.prepare('SELECT seq,data FROM messages WHERE room_id=? ORDER BY seq').all(id(roomId)).map(x => this.#message(x));
  }
  appendMessage(input, actor) {
    assertExplicitCaller(actor);
    if (actor.kind !== 'local-owner' && actor.kind !== 'local-employee') throw new CrewLinkError('auth/trusted-writer-required');
    const visibilityScope = visibilityScopeOf(input);
    if (!scopes.includes(visibilityScope) || !Array.isArray(input.audience) || !input.audience.length
      || (visibilityScope === 'file_read_required' && (!input.fileIds?.length))) throw new TypeError('Invalid message scope');
    const row = { role: input.role === 'assistant' ? 'assistant' : 'user', messageId: input.messageId ?? randomUUID(), roomId: id(input.roomId), text: input.text ?? '', thinking: input.thinking ?? '', toolCalls: input.toolCalls ?? [],
      visibilityScope, audience: [...input.audience], fileIds: input.fileIds ?? [], authorPrincipalId: input.authorPrincipalId ?? principalOf(actor), authorLabel: input.authorLabel ?? actor.callerId, createdAt: Date.now(), attachments: input.attachments ?? [], replyTo: input.replyTo ?? null, process: input.process ?? [], runId: input.runId ?? null };
    if (input.systemEvent === 'member_joined' && input.role === 'system' && actor.kind === 'local-owner') {
      row.role = 'system'; row.systemEvent = input.systemEvent;
    }
    if (row.role === 'assistant' && actor.kind === 'local-employee' && input.originMessageId) {
      row.originMessageId = input.originMessageId;
      if (input.revisionOf) row.revisionOf = input.revisionOf;
    }
    if (row.role === 'assistant' && actor.kind === 'local-employee' && input.projectReferences) row.projectReferences = input.projectReferences;
    if (row.role === 'assistant' && input.contextTrace && actor.kind === 'local-employee') row.contextTrace = input.contextTrace;
    if (input.partnerAssignment && actor.kind === 'local-employee') row.partnerAssignment = true;
    // Remember the audience boundary even if the partner is removed later.
    const project = !row.roomId.startsWith('private:') && this.getProject(row.roomId);
    if (input.external || input.joinedLinkId || input.kind === 'peer_dm' || project?.external ||
        project?.joinedLinkId || project?.members?.some(m => /^(?:peer|human):/.test(m.principalId))) row.external = true;
    if (input.linkMirror && project?.joinedLinkId && row.attachments?.length && /^(peer|human):/.test(row.authorPrincipalId))
      row.localMirror = project.joinedLinkId;
    if (row.localMirror && input.localMirrorSource) row.localMirrorSource = input.localMirrorSource;
    if (project && !project.joinedLinkId && visibilityScope === 'room_public') {
      row.roomBroadcast = project.members.every(m => row.audience.includes(m.principalId));
    }
    if (input.meetingSource) row.meetingSource = input.meetingSource;
    if (input.forwarded === true) row.forwarded = true;
    if (input.groupUpload && row.role === 'user' && row.attachments?.length && visibilityScope !== 'owner_only' &&
        !row.forwarded && !row.replyTo && row.authorPrincipalId === this.getProject(row.roomId)?.ownerPrincipalId)
      row.groupUpload = true;
    if (!Array.isArray(row.attachments) || row.attachments.length > CHAT_LIMITS.attachments || row.attachments.some(a => !a || typeof a.id !== 'string' || typeof a.name !== 'string')) throw new TypeError('Invalid attachments');
    if (row.replyTo) {
      const source = this.getMessage(row.replyTo.messageId);
      // New partners get the current post only. The old quoted excerpt is
      // never part of the public projection or the partner wire message.
      const publicQuote = source?.roomBroadcast && source.visibilityScope === 'room_public' && !source.fileIds?.length;
      if (!source || source.roomId !== row.roomId || row.audience.some(principal => !source.audience.includes(principal) &&
          !(publicQuote && /^(peer|human):/.test(principal))) ||
          (source.visibilityScope !== 'room_public' && row.visibilityScope !== source.visibilityScope))
        throw new CrewLinkError('message/invalid-reply');
      row.replyTo = { messageId: source.messageId, senderName: source.authorLabel,
        excerpt: (source.text.trim() ? source.text : source.attachments.map(file => file.name).join('、')).slice(0,4000) };
      if (source.external || source.forwarded || source.partnerAssignment || /^(peer|human):/.test(source.authorPrincipalId))
        row.external = true;
    }
    id(row.messageId);
    const result = this.#db.prepare('INSERT INTO messages(message_id,room_id,data,attachments_json,attachment_text,reply_to_json,process_json) VALUES(?,?,?,?,?,?,?)').run(row.messageId, row.roomId, JSON.stringify(row), JSON.stringify(row.attachments), attachmentText(row.attachments), JSON.stringify(row.replyTo), JSON.stringify(row.process));
    const message = { ...row, seq: Number(result.lastInsertRowid) };
    if (project && !input.linkMirror && visibilityScope === 'room_public' && project.status === 'active')
      this.#mirrorLocal(project, message);
    return message;
  }
  // The transport publishes metadata first, then installs verified local
  // references. Never recreate a removed history row or edit a local upload.
  replacePartnerAttachments(roomId, messageId, attachments, actor) {
    requireOwner(actor);
    const project = this.getProject(roomId), message = this.getMessage(messageId);
    const restricted = Array.isArray(attachments) && attachments.every(a => a?.transferStatus === 'restricted');
    if (!messageId.startsWith('partner:') || message?.roomId !== roomId || message.visibilityScope !== 'room_public' ||
        project?.status !== 'active' || project.ownerPrincipalId !== principalOf(actor) ||
        (!restricted && project.joinedLinkId && !this.capabilities(roomId,actor).allowExternalDownload) ||
        !Array.isArray(attachments) || !attachments.length || attachments.length !== message.attachments.length ||
        attachments.some(a => !a || typeof a.id !== 'string' || typeof a.name !== 'string' || (a.roomId && a.roomId !== roomId)))
      throw new CrewLinkError('auth/file-access-denied');
    const json = JSON.stringify(attachments);
    this.#db.prepare(`UPDATE messages SET data=json_set(data,'$.attachments',json(?)),attachments_json=?,attachment_text=?
      WHERE message_id=? AND room_id=?`).run(json,json,attachmentText(attachments),messageId,roomId);
    return this.getMessage(messageId);
  }
  updateMessageOcr(roomId, messageId, attachments, actor) {
    requireOwner(actor);
    const message = this.getMessage(messageId);
    if (!message || message.roomId !== roomId || message.authorPrincipalId !== principalOf(actor)) return;
    let changed = false;
    for (const row of message.attachments) {
      if (row.kind !== 'image' || row.extractionStatus !== 'pending') continue;
      const match = attachments.find(a => a.roomId === roomId && a.id === row.id && a.sha256 === row.sha256);
      if (!match) continue;
      row.ocrText = match.ocrText;
      if (match.ocrLanguageMissing) row.ocrLanguageMissing = true;
      row.extractionStatus = match.extractionStatus;
      changed = true;
    }
    if (!changed) return;
    const json = JSON.stringify(message.attachments);
    this.#db.prepare(`UPDATE messages SET data=json_set(data,'$.attachments',json(?)),attachments_json=?,attachment_text=?
      WHERE message_id=? AND room_id=?`).run(json,json,attachmentText(message.attachments),messageId,roomId);
  }
  visibleMessages(roomId, actor, messageId) {
    assertExplicitCaller(actor); const cap = this.capabilities(roomId, actor), principal = principalOf(actor);
    const messages = filterVisibleItems(this.listMessages(roomId, messageId).filter(x => x.audience.includes(principal)).map(x => ({ ...x, visibility: x.visibilityScope })), cap);
    if (actor.kind === 'peer-human' || actor.kind === 'peer-employee') return messages.flatMap(message => {
      const body = message.systemEvent === 'member_joined' ? {text:publicText(message.text),attachments:[]} : publicMessage(message);
      if (!body) return [];
      return [this.#redactPartner({
        ...fieldsOf(message,'messageId roomId seq role systemEvent authorPrincipalId createdAt visibilityScope'),
        authorLabel:publicText(message.authorLabel), text:body.text,
        attachments:body.attachments.map(({name,size}) => ({name,size})),
      })];
    });
    if (actor.kind !== 'local-owner') for (const message of messages) {
      delete message.contextTrace;
      delete message.projectReferences;
    }
    return messages;
  }
  publishScopedMessage(messageId, actor) {
    requireOwner(actor);
    const record = this.#db.prepare('SELECT data FROM messages WHERE message_id=?').get(id(messageId));
    if (!record) throw new CrewLinkError('message/not-found');
    const row = JSON.parse(record.data), project = this.getProject(row.roomId);
    if (!project || project.ownerPrincipalId !== principalOf(actor)) throw new CrewLinkError('auth/project-owner-required');
    return this.appendMessage({ ...row, messageId: randomUUID(), visibilityScope: 'room_public', audience: project.members.map(x => x.principalId), fileIds: [] }, actor);
  }
  usageState() { return { employees: Object.fromEntries(this.listEmployees().map(x => [x.id, { ...x, bot_id: x.id }])), projects: Object.fromEntries(this.listProjects().map(x => [x.id, { ...x, group_chat_ref: x.id }])) }; }
  close() { this.#db.close(); }
}
