import test from 'node:test';
import assert from 'node:assert/strict';
import { providerModels, filterProviderModels } from '../apps/desktop/settings-wave2.js';
import { PERMISSION_PRESETS } from '../packages/shared/employee-permissions.js';

test('provider picker filters large catalogs without losing unchecked candidates', () => {
  const config = { discoveredModels: Array.from({ length: 45 }, (_, index) => `vendor/model-${index}`), manualModels: ['vendor/model-0', 'custom/model'] };
  const models = providerModels(config, ['removed/model']);
  assert.equal(models.length, 47);
  assert.deepEqual(filterProviderModels(models, ' CUSTOM ', false), ['custom/model']);
  assert.deepEqual(filterProviderModels(models, 'model-4', true, ['vendor/model-40', 'vendor/model-41']), ['vendor/model-4', 'vendor/model-42', 'vendor/model-43', 'vendor/model-44']);
  assert.deepEqual(filterProviderModels(models, '', true, models), []);
  assert.equal(filterProviderModels(models).length, 47);
});

test('employee slider saves an exact employee-only patch, defers drag updates, and rolls back errors', async () => {
  const { build } = await import('esbuild');
  const { runInNewContext } = await import('node:vm');
  const { fileURLToPath } = await import('node:url');
  const stubs = {
    react: `let values = [], cursor = 0; export const begin = () => { cursor = 0; }; export function useState(initial) { const i = cursor++; if (!(i in values)) values[i] = initial; return [values[i], next => { values[i] = typeof next === 'function' ? next(values[i]) : next; }]; } export function useRef(initial) { const i = cursor++; if (!(i in values)) values[i] = { current: initial }; return values[i]; } export const useEffect = () => {};`,
    'react/jsx-runtime': `export const jsx = (type, props) => ({ type, props }); export const jsxs = jsx;`,
    './components/InfoTip.jsx': `export const InfoTip = () => null;`,
    './ui.jsx': `export const errorText = () => '保存失败，请重试';`,
  };
  const result = await build({ stdin: { contents: `export { LiveEmployeePermissions, EmployeePermissions } from './apps/desktop/EmployeePermissions.jsx'; export { begin } from 'react';`, resolveDir: fileURLToPath(new URL('..', import.meta.url)) }, bundle: true, write: false, format: 'cjs', jsx: 'automatic', plugins: [{ name: 'permission-fixture', setup(builder) {
    builder.onResolve({ filter: /.*/ }, args => Object.hasOwn(stubs, args.path) ? { path: args.path, namespace: 'fixture' } : undefined);
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({ contents: stubs[args.path] }));
  } }] });
  const module = { exports: {} }, calls = [];
  runInNewContext(result.outputFiles[0].text, { module, exports: module.exports });
  const { LiveEmployeePermissions, begin } = module.exports;
  const employee = { id: 'writer', name: '林岚', sandbox: 'workspace_write', approval: 'on_request', reviewer: 'user', tools:['read_project_file'] };
  const mutate = (channel, payload) => { const pending = Promise.withResolvers(); calls.push({ channel, payload, pending }); return pending.promise; };
  const render = () => {
    begin(); const child = LiveEmployeePermissions({ employee, mutate });
    return child.type(child.props);
  };
  const nodes = tree => !tree || typeof tree !== 'object' ? [] : [tree, ...[tree.props?.children].flat(Infinity).flatMap(nodes)];
  const buttons = () => nodes(render()).filter(node => node.type === 'button');
  const slider = () => nodes(render()).find(node => node.props.type === 'range').props;
  const readConfirmation = () => nodes(render()).find(node => node.props.role === 'switch')?.props;
  assert.deepEqual(buttons().map(node => node.props.children), ['只读', '项目文件夹自动', '智能把关', '完全访问', '恢复标准工具集']);
  assert.equal(slider()['aria-valuetext'], '项目文件夹自动');
  assert.equal(readConfirmation(), undefined);
  const save = buttons()[2].props.onClick();
  assert.equal(buttons()[2].props['aria-pressed'], true);
  assert.equal(slider().disabled, false);
  assert.equal(slider()['aria-busy'], true);
  await buttons()[3].props.onClick(); assert.equal(calls.length, 1);
  assert.equal(calls[0].channel, 'employee:update');
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0].payload)), { employeeId: 'writer', patch: { sandbox: 'workspace_write', reviewer: 'auto_review', approval: 'on_request' } });
  calls[0].pending.reject(new Error('failed')); await save;
  assert.equal(buttons()[1].props['aria-pressed'], true);
  assert.equal(readConfirmation(), undefined);
  assert.equal(nodes(render()).find(node => node.props.role === 'alert').props.children, '保存失败，请重试');
  const retry = buttons()[0].props.onClick(); calls[1].pending.resolve(); await retry;
  assert.equal(buttons()[0].props['aria-pressed'], true);
  assert.equal(calls[1].payload.patch.reviewer, 'user');
  const status = () => nodes(render()).find(node => node.props.role === 'status').props.children;
  let dragStep;
  const pointer = { currentTarget: { setPointerCapture() {}, getBoundingClientRect: () => ({ left: 10, width: 344 }),
    parentElement: { style: { setProperty(_, step) { dragStep = step; }, removeProperty() {} } } }, pointerId: 1 };
  assert.equal(status(), '已保存');
  slider().onPointerDown(pointer);
  assert.equal(status(), '尚未生效 · 当前为「只读」');
  for (const [index, clientX] of [53, 139, 225, 311].entries()) {
    slider().onPointerMove({ ...pointer, clientX });
    assert.equal(dragStep, index);
  }
  slider().onPointerCancel(pointer);
  assert.equal(status(), '已保存');
  slider().onPointerDown(pointer);
  slider().onChange({ target: { value: '2' } });
  assert.equal(calls.length, 2);
  assert.equal(slider()['aria-valuetext'], '智能把关');
  assert.equal(status(), '尚未生效 · 当前为「只读」');
  slider().onPointerUp({ currentTarget: { value: '3' } });
  assert.equal(calls.length, 2);
  assert.equal(buttons()[4].props.children, '确认允许');
  assert.equal(status(), '尚未生效 · 当前为「只读」');
  buttons()[5].props.onClick();
  assert.equal(status(), '已保存');
  assert.equal(slider()['aria-valuetext'], '只读');
  buttons()[3].props.onClick();
  assert.equal(calls.length, 2);
  const drag = buttons()[4].props.onClick();
  assert.equal(calls.length, 3);
  assert.equal(calls[2].payload.patch.sandbox, 'danger_full_access');
  calls[2].pending.resolve(); await drag;
  assert.equal(slider().disabled, false);
  assert.equal(slider()['aria-valuetext'], '完全访问');
  assert.equal(nodes(render()).find(node => node.props.className === 'ui-step-slider').props.style['--step'], 3);
  assert.match(nodes(render()).find(node => node.props.label === '权限说明').props.text, /直接读写/);
  assert.equal(nodes(render()).some(node => node.props.role === 'alert'), false);
  const downgrade = buttons()[1].props.onClick();
  assert.equal(calls[3].payload.patch.sandbox, 'workspace_write');
  calls[3].pending.resolve(); await downgrade;
  const restore = buttons().find(node => node.props.children === '恢复标准工具集').props.onClick();
  assert.deepEqual(JSON.parse(JSON.stringify(calls[4].payload)), {employeeId:'writer',patch:{restoreStandardTools:true}});
  calls[4].pending.resolve({tools:['list_project_files','read_project_file','write_project_file','create_deliverable','read_project_files','search_project_files','edit_project_file']});
  await restore;
  assert.equal(buttons().length,4);
  assert.equal(slider()['aria-valuetext'],'项目文件夹自动');
  assert.equal(nodes(render()).find(node => node.type === 'summary').props.children.filter(Boolean).join(''), '项目工具 · 7/7');

  const draftModule = { exports: {} };
  runInNewContext(result.outputFiles[0].text, { module: draftModule, exports: draftModule.exports });
  let draft;
  const renderDraft = (value = employee) => {
    draftModule.exports.begin();
    return draftModule.exports.EmployeePermissions({ value, requireConfirmation: true, confirmationSubject: '林岚',
      onChange: patch => { draft = patch; } });
  };
  const form = renderDraft();
  assert.equal(nodes(form).some(node => node.props.role === 'group' && node.props['aria-label'] === '确认完全访问'), false);
  nodes(form).find(node => node.type === 'button' && node.props.children === '完全访问').props.onClick();
  assert.equal(draft, undefined);
  let confirm = nodes(renderDraft()).find(node => node.props.role === 'group' && node.props['aria-label'] === '确认完全访问');
  assert.ok(confirm);
  const promptText = [confirm.props.children[0].props.children].flat(Infinity).filter(value => typeof value === 'string').join('');
  assert.match(promptText, /确定让林岚.*运行任意程序和联网/);
  nodes(confirm).find(node => node.type === 'button' && node.props.children === '取消').props.onClick();
  assert.equal(draft, undefined);
  assert.equal(nodes(renderDraft()).find(node => node.type === 'button' && node.props.children === '项目文件夹自动').props['aria-pressed'], true);
  nodes(renderDraft()).find(node => node.type === 'button' && node.props.children === '完全访问').props.onClick();
  confirm = nodes(renderDraft()).find(node => node.props.role === 'group' && node.props['aria-label'] === '确认完全访问');
  nodes(confirm).find(node => node.type === 'button' && node.props.children === '确认允许').props.onClick();
  assert.equal(draft.sandbox, 'danger_full_access');
  assert.equal(calls.length, 5);
  const alreadyFull = renderDraft({ ...employee, ...PERMISSION_PRESETS.danger_full_access });
  assert.equal(nodes(alreadyFull).some(node => node.props.role === 'group' && node.props['aria-label'] === '确认完全访问'), false);
});
