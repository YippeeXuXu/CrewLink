import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { SkillRegistry, MAX_SKILL_BYTES, parseSkillContent } from '../packages/runtime/skill-registry.mjs';
import { fitSkillCatalog } from '../packages/runtime/agent-context.mjs';
import { estimateTokens } from '../packages/runtime/model-window.mjs';
import { WorkspaceStore } from '../packages/runtime/workspace-store.mjs';
import { createSetupTools } from '../packages/runtime/setup-tools.mjs';

const owner = { kind: 'local-owner', callerId: 'owner' };
const peer = { kind: 'peer-human', callerId: 'peer', nodeId: 'a'.repeat(64) };
const content = (name = '写作助手', body = '写出简洁、清楚的中文。', extra = '') => `---\nname: ${name}\ndescription: 帮助写作\n${extra}---\n${body}`;
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'crewlink-skills-'));
  const store = new WorkspaceStore(join(root, 'workspace.sqlite'), { defaultProjectsRoot: join(root, 'projects') }); store.initialize(owner);
  const skills = new SkillRegistry(join(root, 'skills.sqlite'), { localSkillDirs: [] });
  t.after(() => { skills.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  return { root, store, skills };
}

test('U-121 · built-in setup persists local edits without changing identity or deletion protections', t => {
  const { root, skills } = fixture(t);
  const builtin = skills.list(owner)[0];
  assert.equal(builtin.id, 'crewlink-setup'); assert.equal(builtin.name, 'CrewLink-setup');
  assert.equal(skills.catalog().length, 26);
  assert.equal(skills.catalog({external:true}).length, 24);
  const edited = builtin.content + '\n先查现有清单。';
  assert.equal(skills.save({ id:builtin.id, content:edited },owner).customized, true);
  assert.throws(() => skills.save({ id:builtin.id, content:'broken' },owner), {code:'skill/frontmatter-required'});
  assert.equal(skills.getEnabled(builtin.id).content, edited);
  assert.throws(() => skills.delete(builtin.id, owner), { code: 'skill/builtin-readonly' });
  assert.throws(() => skills.save({ id: builtin.id, source: 'custom' }, owner), { code: 'skill/immutable-source' });
  assert.throws(() => skills.save({ content: content('CrewLink-setup') }, owner), { code: 'skill/reserved-name' });
  skills.save({ id: builtin.id, enabled: false }, owner);
  const reopened = new SkillRegistry(join(root, 'skills.sqlite'), { localSkillDirs: [] });
  try {
    assert.equal(reopened.get(builtin.id, owner).content, edited);
    const restored = reopened.restoreDefault(builtin.id,owner);
    assert.equal(restored.enabled, false);
    assert.equal(restored.customized, false);
    assert.equal(restored.content, builtin.content);
    assert.equal(reopened.getEnabled(builtin.id), null);
  } finally { reopened.close(); }
});

test('U-209 · bundled references are separately readable, exact, and scoped to the enabled builtin', t => {
  const {root, skills} = fixture(t), id = 'work-preflight';
  const guide = skills.readSkill(id);
  const folder = new URL('../skills/work-preflight/', import.meta.url);
  const files = readdirSync(new URL('references/',folder),{recursive:true})
    .filter(path => path.endsWith('.md')).map(path => 'references/' + path.replaceAll('\\','/'));
  assert.equal(files.length,21);
  assert.deepEqual([...guide.resources].sort(), files.sort());
  assert.equal(guide.content,readFileSync(new URL('SKILL.md',folder),'utf8'));
  for (const resource of files) {
    const raw = readFileSync(new URL(resource,folder),'utf8');
    const result = skills.readSkill(id,{resource});
    assert.equal(result.resource,resource);
    assert.equal(result.content,raw);
    assert.equal(skills.readSkill(id,{external:true,resource}).content,raw);
    assert.ok(!guide.content.includes(raw));
  }
  const denied = (key, resource, external = false) =>
    assert.throws(() => skills.readSkill(key,{external,resource}), {code:'skill/not-found'});
  for (const path of ['../SKILL.md', 'agents/openai.yaml', 'references/../SKILL.md', 'references/01-Alignment.md',
    'references%2F01-alignment.md', 'references\\01-alignment.md', '/references/01-alignment.md', '', null]) denied(id,path);
  const resource = 'references/01-alignment.md';
  denied('tech-debug',resource);
  const local = join(root,'local');
  mkdirSync(join(local,'references'),{recursive:true});
  writeFileSync(join(local,'SKILL.md'),content(id,'本机同名技能'));
  writeFileSync(join(local,resource),'本机资料');
  skills.syncLocalSkillDirs({dirs:[local]},owner);
  const synced = skills.list(owner).find(row => row.source === 'synced');
  assert.deepEqual(skills.readSkill(synced.id).resources,[resource]);
  denied(synced.id,resource);
  assert.equal(skills.readSkill(id).content,guide.content);
  skills.save({id,content:guide.content + '\n自定义说明'},owner);
  assert.deepEqual(skills.readSkill(id).resources,guide.resources);
  assert.equal(skills.readSkill(id,{resource}).content,readFileSync(new URL(resource,folder),'utf8'));
  denied(id,resource,true);
  skills.restoreDefault(id,owner);
  assert.ok(skills.readSkill(id,{resource}).content);
  skills.save({id,enabled:false},owner);
  denied(id,undefined);
  denied(id,resource);
  denied(id,resource,true);
  assert.match(skills.readSkill(synced.id).content,/本机同名技能/);
});

test('custom skill CRUD and multiline frontmatter update the global catalog', t => {
  const { skills } = fixture(t);
  const parsed = parseSkillContent('---\nname: "写作"\ndescription: >-\n  简洁表达\n  清楚说明\n---\n正文');
  assert.equal(parsed.description, '简洁表达 清楚说明');
  const metadata = parseSkillContent('---\nname: 写作\nmetadata:\n  name: 不覆盖\n  labels:\n    - 常用\ndescription: 简洁表达\nallowed-tools:\n- Read\n- Write\n---\n正文');
  assert.equal(metadata.name, '写作'); assert.equal(metadata.description, '简洁表达');
  assert.throws(() => parseSkillContent('---\nname: 写作\nname: 重复\ndescription: 简洁表达\n---\n正文'), { code: 'skill/invalid-frontmatter' });
  const skill = skills.save({ content: content() }, owner);
  assert.deepEqual(skills.catalog().find(row => row.id === skill.id), {id:skill.id, name:skill.name, description:skill.description});
  skills.save({ id: skill.id, content: content('改名') }, owner);
  assert.equal(skills.getEnabled(skill.id).name, '改名');
  skills.delete(skill.id, owner); assert.equal(skills.get(skill.id, owner), null);
});

test('local imports accept files/folders but reject size overflow, traversal and symlink escape', t => {
  const { root, skills } = fixture(t), folder = join(root, 'local'); mkdirSync(folder);
  writeFileSync(join(folder, 'SKILL.md'), content());
  assert.equal(skills.importFromPath(folder, owner).source, 'imported');
  assert.equal(skills.importFromPath(join(folder, 'SKILL.md'), owner).source, 'imported');
  assert.throws(() => skills.importFromPath(`${folder}/../local/SKILL.md`, owner), { code: 'skill/unsafe-path' });
  assert.throws(() => skills.importFromPath(`${folder}\\..\\local\\SKILL.md`, owner), { code: 'skill/unsafe-path' });
  const escaped = join(root, 'escape'); mkdirSync(escaped); symlinkSync(join(folder, 'SKILL.md'), join(escaped, 'SKILL.md'));
  assert.throws(() => skills.importFromPath(escaped, owner), { code: 'skill/unsafe-path' });
  symlinkSync(folder, join(root, 'linked-folder'));
  assert.throws(() => skills.importFromPath(join(root, 'linked-folder'), owner), { code: 'skill/unsafe-path' });
  assert.throws(() => skills.importFromPath(join(root, 'linked-folder', 'SKILL.md'), owner), { code: 'skill/unsafe-path' });
  writeFileSync(join(folder, 'SKILL.md'), 'x'.repeat(MAX_SKILL_BYTES + 1));
  assert.throws(() => skills.importFromPath(folder, owner), { code: 'skill/content-too-large' });
  assert.throws(() => skills.save({ content: content('x', '界'.repeat(MAX_SKILL_BYTES / 2)) }, owner), { code: 'skill/content-too-large' });
});

test('every skill management operation fails closed for missing identity and remote callers', t => {
  const { skills } = fixture(t);
  for (const actor of [undefined, peer]) for (const run of [
    () => skills.restoreDefault('crewlink-setup', actor), () => skills.list(actor), () => skills.get('crewlink-setup', actor), () => skills.save({ content: content() }, actor),
    () => skills.delete('crewlink-setup', actor), () => skills.importFromPath('/missing', actor),
  ]) assert.throws(run, { code: actor ? 'auth/local-owner-required' : 'auth/missing-identity' });
});

test('setup tools recheck owner, exact private room and enabled setup guide, rejecting forged arguments', async t => {
  const { store, skills } = fixture(t), tools = createSetupTools({ workspaceStore: store, skillRegistry: skills });
  const context = { confirmSetup: async () => ({ selectedIds: ['confirm'] }), actor: owner, employeeId: 'steward', roomId: 'private:local-owner:owner:steward' };
  assert.equal(tools.canUse(context), true);
  for (const patch of [{ actor: peer }, { external: true }, { projectId: 'project' }, { roomId: 'private:local-owner:other:steward' }]) {
    assert.equal(tools.canUse({ ...context, ...patch }), false);
    assert.throws(() => tools.execute('crewlink_create_employee', { name: '越权' }, { ...context, ...patch }));
  }
  for (const args of [{ name: '越权', tools: ['read_project_file'] }, { name: '越权', actor: owner }, { name: '  ' }]) assert.throws(() => tools.execute('crewlink_create_employee', args, context), { code: 'setup/invalid-arguments' });
  assert.throws(() => tools.execute('crewlink_create_project', { name: '越权', workspaceDir: '/tmp', localDir: '/tmp' }, context), { code: 'setup/invalid-arguments' });
  const employee = await tools.execute('crewlink_create_employee', { name: '编辑', role: '写作' }, context);
  const regular = { ...context, employeeId: employee.id, roomId: 'private:local-owner:owner:' + employee.id };
  assert.equal(tools.canUse(regular), false);
  assert.throws(() => tools.execute('crewlink_get_setup_status', {}, regular), {code:'auth/setup-denied'});
  for (const [name,args] of [
    ['crewlink_create_employee',{name:'编辑',skills:[]}],
    ['crewlink_update_employee',{employeeId:employee.id,skillIds:[]}],
    ['crewlink_batch_update_employees',{employeeIds:[employee.id],patch:{addSkillIds:[]}}],
  ]) assert.throws(() => tools.execute(name,args,context), {code:'setup/invalid-arguments'});
  assert.deepEqual(store.getEmployee(employee.id).tools, ['list_project_files', 'read_project_file', 'create_deliverable', 'write_project_file', 'read_project_files', 'search_project_files', 'edit_project_file']);
  const project = await tools.execute('crewlink_create_project', { name: '安全项目' }, context);
  assert.ok(store.getProject(project.id).workspaceDir.startsWith(store.defaultProjectsRoot));
  store.saveProviderAccount({ id: 'setup-test', vendor: 'magpie', discoveredModels: ['fast', 'deep'] }, owner);
  assert.throws(() => tools.execute('crewlink_create_model_group', {}, context), { code: 'auth/setup-denied' });
  assert.equal(Object.hasOwn(tools.execute('crewlink_get_setup_status', {}, context), 'modelGroups'), false);
  skills.save({ id: 'crewlink-setup', enabled: false }, owner);
  assert.throws(() => tools.execute('crewlink_create_employee', { name: '已撤销' }, context), { code: 'auth/setup-denied' });
  assert.equal(store.listEmployees().length, 2);
});

test('setup status returns whitelisted metadata only, never credentials or endpoint URLs', t => {
  const { store, skills } = fixture(t);
  const original = store.listProviderAccounts.bind(store);
  store.listProviderAccounts = () => [{ id: 'test', label: '测试', enabled: true, apiKey: 'SECRET', baseUrl: 'https://SECRET.example', discoveredModels: ['m'], manualModels: [] }];
  const tools = createSetupTools({ workspaceStore: store, skillRegistry: skills });
  const result = tools.execute('crewlink_get_setup_status', {}, { actor: owner, employeeId: 'steward', roomId: 'private:local-owner:owner:steward' });
  assert.doesNotMatch(JSON.stringify(result), /"(?:skills|skillIds|skillModes|alwaysOnSkillIds)"/);
  assert.equal(JSON.stringify(result).includes('SECRET'), false); assert.deepEqual(result.providers[0].models, ['m']);
  store.listProviderAccounts = original;
});


test('local sync recognizes Magpie skills, skips unsafe files and preserves enablement across updates', t => {
  const { root, skills } = fixture(t), shared = join(root, 'shared'); mkdirSync(shared);
  for (const name of ['magpie-workflow', 'oversize', 'invalid', 'linked']) mkdirSync(join(shared, name));
  writeFileSync(join(shared, 'magpie-workflow', 'SKILL.md'), content('magpie-workflow', 'Magpie 同步的技能', 'metadata:\n  source: magpie\nshareableExternal: true\n'));
  writeFileSync(join(shared, 'oversize', 'SKILL.md'), 'x'.repeat(MAX_SKILL_BYTES + 1));
  writeFileSync(join(shared, 'invalid', 'SKILL.md'), 'invalid');
  symlinkSync(join(shared, 'magpie-workflow', 'SKILL.md'), join(shared, 'linked', 'SKILL.md'));
  const result = skills.syncLocalSkillDirs({ dirs: [shared] }, owner);
  assert.equal(result.synced, 1); assert.equal(result.skipped, 3);
  const row = skills.list(owner).find(s => s.name === 'magpie-workflow');
  assert.equal(Object.hasOwn(row, 'sourcePath'), false);
  assert.equal(row.source, 'synced'); assert.ok(!('shareableExternal' in row)); assert.equal(row.enabled, true);
  for (const patch of [{content:'新版正文'},{name:'新名'},{description:'新简介'}])
    assert.throws(() => skills.save({id:row.id,...patch},owner),{code:'skill/synced-readonly'});
  skills.save({ id: row.id, enabled: false }, owner);
  writeFileSync(join(shared, 'magpie-workflow', 'SKILL.md'), content('magpie-workflow', '更新正文'));
  skills.syncLocalSkillDirs({ dirs: [shared, shared] }, owner);
  const next = skills.get(row.id, owner); assert.equal(next.enabled, false); assert.match(next.content, /更新正文/);
  assert.equal(skills.list(owner).filter(s => s.name === 'magpie-workflow').length, 1);
  skills.save({ id: row.id, enabled: true }, owner); assert.ok(skills.catalog().some(item => item.id === row.id));
  assert.throws(() => skills.syncLocalSkillDirs({ dirs: [shared] }, peer), { code: 'auth/local-owner-required' });
  assert.equal(skills.syncLocalSkillDirs({ dirs: [shared + '/../shared', 'relative/path'] }, owner).synced, 0);
  const startup = new SkillRegistry(':memory:', { localSkillDirs: [shared] });
  try { assert.equal(startup.list(owner).filter(s => s.source === 'synced').length, 1); } finally { startup.close(); }
});

test('U-133 · local scan order resolves same-name copies and keeps disabled state', t => {
  const { root, skills } = fixture(t), first = join(root, 'copy-a'), second = join(root, 'copy-b');
  for (const [folder, body] of [[first, '同一份正文'], [second, '同一份正文']]) {
    mkdirSync(folder); writeFileSync(join(folder, 'SKILL.md'), content('共享规则', body));
  }
  const initial = skills.syncLocalSkillDirs({ dirs: [first, second] }, owner);
  assert.equal(initial.synced, 1); assert.equal(initial.skipped, 1);
  const synced = () => skills.list(owner).filter(skill => skill.source === 'synced');
  assert.deepEqual(synced().map(skill => skill.name), ['共享规则']);
  const [canonical] = synced();
  skills.save({ id: canonical.id, enabled: false }, owner);
  skills.syncLocalSkillDirs({ dirs: [first, second] }, owner);
  assert.equal(skills.get(canonical.id, owner).enabled, false);
  assert.equal(skills.catalog().some(skill => skill.name === '共享规则'), false);
  writeFileSync(join(second, 'SKILL.md'), content('共享规则', '另一版正文'));
  const changed = skills.syncLocalSkillDirs({ dirs: [first, second] }, owner);
  assert.equal(changed.synced, 1); assert.equal(changed.skipped, 1);
  assert.equal(synced().length, 1);
  assert.match(skills.get(synced()[0].id, owner).content, /同一份正文/);
});


test('startup scans real Magpie library behind shared symlinks and environment extras without following escapes', t => {
  const { root } = fixture(t), homeDir = join(root, 'home'), library = join(homeDir, '.config/magpie/library/skills'), shared = join(homeDir, '.agents/skills'), extra = join(root, 'extra');
  for (const path of [join(library, 'magpie-real'), shared, join(extra, 'extra-skill')]) mkdirSync(path, { recursive: true });
  writeFileSync(join(library, 'magpie-real', 'SKILL.md'), content('magpie-real'));
  writeFileSync(join(extra, 'extra-skill', 'SKILL.md'), content('extra-skill'));
  symlinkSync(join(library, 'magpie-real'), join(shared, 'magpie-real'));
  const external = join(homeDir, '.dsh/bot/workspace/external-skills/writing'), escape = join(root, 'outside-home');
  mkdirSync(external, { recursive: true }); mkdirSync(escape);
  writeFileSync(join(external, 'SKILL.md'), content('magpie-linked'));
  writeFileSync(join(escape, 'SKILL.md'), content('outside-home'));
  symlinkSync(external, join(library, 'magpie-linked'));
  symlinkSync(escape, join(shared, 'escape'));
  const before = process.env.CREWLINK_EXTRA_SKILL_DIRS; process.env.CREWLINK_EXTRA_SKILL_DIRS = extra;
  const registry = new SkillRegistry(':memory:', { homeDir });
  try {
    assert.deepEqual(registry.list(owner).filter(row => row.source === 'synced').map(row => row.name).sort(), ['extra-skill', 'magpie-linked', 'magpie-real']);
    registry.syncLocalSkillDirs({}, owner);
    assert.equal(registry.list(owner).filter(row => row.name === 'magpie-real').length, 1);
  } finally { registry.close(); if (before === undefined) delete process.env.CREWLINK_EXTRA_SKILL_DIRS; else process.env.CREWLINK_EXTRA_SKILL_DIRS = before; }
});


test('startup ignores a named pipe SKILL.md without blocking on open', { skip: process.platform === 'win32' }, t => {
  const { root } = fixture(t), shared = join(root, 'fifo-skill'); mkdirSync(shared);
  assert.equal(spawnSync('mkfifo', [join(shared, 'SKILL.md')]).status, 0);
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { SkillRegistry } from ${JSON.stringify(new URL('../packages/runtime/skill-registry.mjs', import.meta.url).href)};
    const registry = new SkillRegistry(':memory:', { localSkillDirs: [${JSON.stringify(shared)}] });
    registry.close(); console.log('finished');
  `], { timeout: 3000, encoding: 'utf8' });
  assert.equal(result.error, undefined); assert.equal(result.status, 0); assert.match(result.stdout, /finished/);
});

test('setup status exposes sanitized templates and create_employee inherits templateKey defaults', async t => {
  const { store, skills } = fixture(t), tools = createSetupTools({ workspaceStore: store, skillRegistry: skills });
  const context = { confirmSetup: async () => ({ selectedIds: ['confirm'] }), actor: owner, employeeId: 'steward', roomId: 'private:local-owner:owner:steward' };
  const account = store.saveProviderAccount({ vendor: 'deepseek', manualModels: ['deepseek-chat'] }, owner);
  store.updateTemplate('product-designer', { prompt: '模板核心人设', avatarPreset: 'designer', avatarTone: 'rose', providerAccountId: account.id, modelId: 'deepseek-chat', reasoningEffort: 'off' }, owner);

  const status = tools.execute('crewlink_get_setup_status', {}, context);
  assert.ok(Array.isArray(status.templates) && status.templates.length >= 5);
  const designerTpl = status.templates.find(item => item.key === 'product-designer');
  assert.deepEqual(designerTpl, { key: 'product-designer', name: '产品与流程设计', role: '产品设计', summary: designerTpl.summary, modelTier: 'reasoning', sandbox:'workspace_write', approval:'on_request', reviewer:'user', reasoningEffort: 'off' });
  assert.equal(Object.hasOwn(designerTpl, 'providerAccountId'), false);

  const created = await tools.execute('crewlink_create_employee', { name: 'Mia', templateKey: 'product-designer', persona: '擅长 B2B 桌面软件' }, context);
  const saved = store.getEmployee(created.id);
  assert.equal(saved.templateKey, 'product-designer');
  assert.equal(saved.role, '产品设计');
  assert.equal(saved.avatarPreset, 'designer');
  assert.equal(saved.avatarTone, 'rose');
  assert.equal(saved.providerAccountId, account.id);
  assert.equal(saved.modelId, 'deepseek-chat');
  assert.match(saved.persona, /^模板核心人设[\s\S]*擅长 B2B 桌面软件$/);
  assert.ok(!('skillIds' in created) && !('skillIds' in saved));

  assert.throws(() => tools.execute('crewlink_create_employee', { name: 'Bad', templateKey: 'non-existent' }, context), { code: 'template/not-found' });
  const setupDoc = skills.get('crewlink-setup', owner).content;
  assert.match(setupDoc, /crewlink_get_setup_status/);
  assert.match(setupDoc, /templateKey/);
  assert.match(setupDoc, /ask_user_choice/);
  assert.match(setupDoc, /完全访问时直接建员.*questions 一次问完/);
});

test('U-122 · every packaged guide is editable, discoverable and has a distinct release scan marker', t => {
  const { skills } = fixture(t);
  const root = new URL('../skills/', import.meta.url);
  const dirs = readdirSync(root, { withFileTypes:true }).filter(dir => dir.isDirectory() && !dir.name.startsWith('.'));
  const markers = new Set();
  for (const { name:id } of dirs) {
    const bundled = readFileSync(new URL(id + '/SKILL.md', root), 'utf8');
    const row = skills.get(id, owner);
    assert.equal(row.source,'builtin');
    assert.equal(row.content,bundled);
    assert.ok(skills.catalog().some(item => item.id === id));
    const marker = bundled.split(/\r?\n/).find(line => line.length >= 24);
    assert.ok(marker && !markers.has(marker),id);
    markers.add(marker);
    if (!['crewlink-setup','company-steward'].includes(id)) {
      for (const tool of ['read_project_files','search_project_files','edit_project_file']) assert.ok(bundled.includes(tool),id);
    }
    skills.save({id,content:bundled+'\n团队的本地规则'},owner);
    assert.equal(skills.restoreDefault(id,owner).content,bundled);
  }
  assert.equal(dirs.length,skills.list(owner).filter(row => row.source==='builtin').length);
});

test('U-121 · a pre-existing local guide that now ships as a builtin survives while untouched bundled rows upgrade', t => {
  const { root, skills } = fixture(t);
  const file=join(root,'skills.sqlite'), db=new DatabaseSync(file);
  const key='tech-validate', original=skills.get(key,owner);
  const old={...original,source:'custom',content:original.content+'\n只列供应商简称。',enabled:false};
  delete old.customized;
  const save=db.prepare('UPDATE skills SET data=? WHERE id=?');
  save.run(JSON.stringify(old),key);
  save.run(JSON.stringify({...skills.get('tech-synthesis',owner),content:content('旧版')}),'tech-synthesis');
  db.close();
  const upgraded=new SkillRegistry(file,{localSkillDirs:[]});
  try {
    assert.equal(upgraded.get(key,owner).customized,true);
    assert.equal(upgraded.get(key,owner).content,old.content);
    assert.equal(upgraded.get(key,owner).enabled,false);
    assert.equal(upgraded.get('tech-synthesis',owner).name,'用户反馈与访谈归纳');
    assert.equal(upgraded.restoreDefault(key,owner).content,original.content);
  } finally { upgraded.close(); }
});

test('U-133 · catalog reflects revocations across SQLite connections', t => {
  const { root, skills } = fixture(t);
  const second = new SkillRegistry(join(root, 'skills.sqlite'), { localSkillDirs:[] });
  t.after(() => second.close());
  const read = () => skills.catalog().find(row => row.id === 'tech-ux-copy');
  assert.ok(read());
  second.save({ id:'tech-ux-copy', enabled:false }, owner);
  assert.equal(read(), undefined);
});

test('U-188 · rescan only retires deleted sources in the selected root and preserves disabled state on fallback', t => {
  const {root,skills} = fixture(t);
  const first = join(root,'primary'), second = join(root,'secondary'), unrelated = join(root,'independent');
  for (const directory of [first,second,unrelated]) mkdirSync(directory);
  const file = join(first,'SKILL.md');
  writeFileSync(file,content('同名校对','第一版'));
  writeFileSync(join(second,'SKILL.md'),content('同名校对','备用版'));
  writeFileSync(join(unrelated,'SKILL.md'),content('独立技能'));
  const sync = dirs => skills.syncLocalSkillDirs({dirs},owner);
  sync([unrelated]);
  const custom = skills.save({content:content('手建技能')},owner);
  assert.equal(sync([first,second]).added,1);
  const primary = skills.list(owner).find(row => row.name === '同名校对');
  const fixedTime = primary.syncedAt;
  assert.ok(Number.isFinite(fixedTime));
  assert.equal(sync([first,second]).updated,0);
  assert.equal(skills.get(primary.id,owner).syncedAt,fixedTime);
  skills.save({id:primary.id,enabled:false},owner);
  assert.equal(skills.get(primary.id,owner).syncedAt,fixedTime);
  writeFileSync(file,content('同名校对','新版'));
  assert.equal(sync([first,second]).updated,1);
  const updated = skills.get(primary.id,owner);
  assert.match(updated.content,/新版/);
  assert.ok(updated.syncedAt >= fixedTime);
  assert.equal(updated.enabled,false);
  assert.equal(JSON.stringify(updated).includes(root),false);
  rmSync(file);
  assert.equal(sync([first,second]).removed,1);
  assert.equal(skills.get(primary.id,owner),null);
  const fallback = skills.list(owner).filter(row => row.name === '同名校对');
  assert.equal(fallback.length,1);
  assert.match(fallback[0].content,/备用版/);
  assert.equal(fallback[0].enabled,false);
  rmSync(join(second,'SKILL.md'));
  assert.equal(sync([second]).removed,1);
  assert.equal(skills.get(fallback[0].id,owner),null);
  assert.ok(skills.catalog().some(row => row.name === '独立技能'));
  assert.ok(skills.getEnabled(custom.id));
});

test('U-188 · invalid or oversized guides retain their last good record without blocking sibling cleanup', t => {
  const {root,skills} = fixture(t), library = join(root,'library'), fallback = join(root,'backup');
  const file = join(library,'draft','SKILL.md'), deleted = join(library,'deleted');
  for (const folder of [join(library,'draft'),deleted,fallback]) mkdirSync(folder,{recursive:true});
  writeFileSync(file,content('编辑中的技能','原文'));
  writeFileSync(join(deleted,'SKILL.md'),content('已删除的技能'));
  writeFileSync(join(fallback,'SKILL.md'),content('编辑中的技能','备用版'));
  const sync = () => skills.syncLocalSkillDirs({dirs:[library,fallback]},owner);
  assert.equal(sync().added,2);
  const id = skills.catalog().find(row => row.name === '编辑中的技能').id;
  const disabled = skills.save({id,enabled:false},owner);
  rmSync(deleted,{recursive:true});
  writeFileSync(file,'---\nname: "未闭合\ndescription: 修订中\n---\n');
  assert.equal(sync().removed,1);
  const synced = () => skills.list(owner).filter(row => row.source === 'synced');
  assert.deepEqual(synced(),[disabled]);
  writeFileSync(file,'x'.repeat(MAX_SKILL_BYTES + 1));
  assert.equal(sync().removed,0);
  assert.deepEqual(synced(),[disabled]);
  writeFileSync(file,content('编辑中的技能','修订完成'));
  assert.equal(sync().updated,1);
  assert.equal(skills.get(id,owner).enabled,false);
  assert.match(skills.get(id,owner).content,/修订完成/);
});

test('U-188 · losing a root with a readable parent preserves all rows across restart and reconnect', t => {
  const {root} = fixture(t), library = join(root,'volume'), parked = join(root,'offline');
  for (const name of ['启用中','已停用']) {
    mkdirSync(join(library,name),{recursive:true});
    writeFileSync(join(library,name,'SKILL.md'),content(name));
  }
  const open = () => new SkillRegistry(join(root,'volume.sqlite'),{localSkillDirs:[library]});
  const synced = registry => registry.list(owner).filter(row => row.source === 'synced');
  const initial = open();
  const id = synced(initial).find(row => row.name === '已停用').id;
  initial.save({id,enabled:false},owner);
  const before = synced(initial);
  assert.equal(before.length,2);
  initial.close();
  renameSync(library,parked);
  const registry = open();
  t.after(() => registry.close());
  assert.deepEqual(synced(registry),before);
  assert.equal(registry.syncLocalSkillDirs({},owner).removed,0);
  renameSync(parked,library);
  registry.syncLocalSkillDirs({},owner);
  assert.deepEqual(synced(registry),before);
  rmSync(join(library,'启用中'),{recursive:true});
  assert.equal(registry.syncLocalSkillDirs({},owner).removed,1);
  assert.equal(registry.get(id,owner).enabled,false);
});

test('U-188 · restart retires a deleted directory but not a root replaced by an unsafe link', t => {
  const {root} = fixture(t), directory = join(root,'source'), other = join(root,'other'), db = join(root,'restart.sqlite');
  mkdirSync(other);
  mkdirSync(join(directory,'guide'),{recursive:true});
  writeFileSync(join(directory,'guide','SKILL.md'),content('跨重启'));
  const open = () => new SkillRegistry(db,{localSkillDirs:[directory]});
  const current = open();
  const id = current.catalog().find(row => row.name === '跨重启').id;
  current.close();
  rmSync(directory,{recursive:true});
  symlinkSync(other,directory,'junction');
  const interrupted = open();
  try { assert.ok(interrupted.getEnabled(id)); } finally { interrupted.close(); }
  rmSync(directory);
  mkdirSync(directory);
  const reopened = open();
  try { assert.equal(reopened.getEnabled(id),null); } finally { reopened.close(); }
});

test('U-189 · even zero optional tokens preserve the reserved skill search hint', () => {
  const skills = Array.from({length:70},(_,i) => ({id:'skill-'+i,name:'技能 '+i,description:'重复'.repeat(100)}));
  const fit = budget => fitSkillCatalog(skills,new Set(['skill-69']),'技能 68',budget);
  const minimum = fit(0);
  assert.match(minimum.text,/技能目录.*read_skill.*query.*skillId/);
  assert.equal(minimum.count,0);
  const limited = fit(80);
  assert.ok(limited.count > 0 && limited.count < skills.length);
  assert.match(limited.text.split('\n')[1],/^\[skill-69\]/);
  assert.ok(estimateTokens(JSON.stringify(limited.text)) - estimateTokens(JSON.stringify(minimum.text)) <= 80);
});

test('U-188 · a temporarily absent volume cannot re-enable a disabled guide via a fallback or reconnect', t => {
  const {root} = fixture(t), mounted = join(root,'volume'), parked = join(root,'offline');
  const primary = join(mounted,'skills'), fallback = join(root,'fallback'), file = join(root,'mounted.sqlite');
  for (const directory of [primary,fallback]) {
    mkdirSync(directory,{recursive:true});
    writeFileSync(join(directory,'SKILL.md'),content('离线核对',directory === primary ? '原件' : '备用'));
  }
  const open = () => new SkillRegistry(file,{localSkillDirs:[primary,fallback]});
  const original = open();
  const id = original.catalog().find(row => row.name === '离线核对').id;
  original.save({id,enabled:false},owner);
  original.close();
  renameSync(mounted,parked);
  const registry = open();
  t.after(() => registry.close());
  const disabled = () => {
    const rows = registry.list(owner).filter(row => row.name === '离线核对');
    assert.deepEqual(rows.map(row => [row.id,row.enabled]),[[id,false]]);
    assert.equal(registry.catalog().some(row => row.name === '离线核对'),false);
  };
  disabled();
  renameSync(parked,mounted);
  registry.syncLocalSkillDirs({},owner);
  disabled();
  rmSync(join(primary,'SKILL.md'));
  assert.equal(registry.syncLocalSkillDirs({},owner).removed,1);
  const replacement = registry.list(owner).find(row => row.name === '离线核对');
  assert.match(replacement.content,/备用/);
  assert.equal(replacement.enabled,false);
});

test('U-188 · a complete default scan cleans legacy synchronized records while leaving manual entries alone', t => {
  const {root,skills} = fixture(t), homeDir = join(root,'home');
  mkdirSync(homeDir);
  const custom = skills.save({content:content('手动技能')},owner);
  const file = join(root,'skills.sqlite'), db = new DatabaseSync(file);
  const id = 'synced-legacy';
  try {
    db.prepare('INSERT INTO skills (id,data) VALUES (?,?)').run(id,JSON.stringify({...custom,id,source:'synced'}));
  } finally { db.close(); }
  const localSkillDirs = [join(homeDir,'.agents/skills')];
  const unavailable = new SkillRegistry(file,{homeDir,localSkillDirs});
  try { assert.ok(unavailable.get(id,owner)); } finally { unavailable.close(); }
  mkdirSync(localSkillDirs[0],{recursive:true});
  const upgraded = new SkillRegistry(file,{homeDir,localSkillDirs});
  try {
    assert.equal(upgraded.get(id,owner),null);
    assert.equal(upgraded.get(custom.id,owner).content,custom.content);
  } finally { upgraded.close(); }
});
