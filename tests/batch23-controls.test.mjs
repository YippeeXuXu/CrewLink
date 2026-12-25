import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { dropdownPosition, dropdownContentHeight, multiSelectValues } from '../apps/desktop/components/dropdown-position.js';

test('dropdown placement flips upward and clamps within small viewport edges', () => {
  const viewport = { width: 360, height: 480 };
  for (const rect of [
    { left: 250, top: 400, bottom: 440, width: 160 },
    { left: -20, top: 10, bottom: 50, width: 700 },
    { left: 15, top: 230, bottom: 270, width: 100 },
  ]) {
    const position = dropdownPosition(rect, viewport, 600);
    assert.ok(position.left >= 8);
    assert.ok(position.left + position.width <= viewport.width - 8);
    assert.ok(position.top >= 8);
    assert.ok(position.top + position.maxHeight <= viewport.height - 8);
    assert.ok(position.maxHeight <= 320);
  }
  const upward = dropdownPosition({ left: 250, top: 400, bottom: 440, width: 160 }, viewport, 600);
  assert.equal(upward.top, 75);
  assert.equal(upward.width, 220);
});

test('multi-select bulk operations preserve disabled selections', () => {
  const options = [{ value: 'global', disabled: true }, { value: 'write' }, { value: 'design' }, { value: 'unavailable', disabled: true }];
  assert.deepEqual(multiSelectValues(options, ['global', 'write'], 'none'), ['global']);
  assert.deepEqual(multiSelectValues(options, ['global'], 'all'), ['global', 'write', 'design']);
  assert.deepEqual(multiSelectValues(options, ['global', 'write'], 'toggle', 'write'), ['global']);
  assert.deepEqual(multiSelectValues(options, ['global'], 'toggle', 'global'), ['global']);
});

test('clearing a filtered multi-select measures clipped option content and flips toward roomier space', () => {
  const options = { scrollHeight: 50, clientHeight: 50 };
  const popup = { scrollHeight: 100, clientHeight: 100, offsetHeight: 102, querySelectorAll: () => [options] };
  const rect = { left: 20, top: 220, bottom: 260, width: 240 }, viewport = { width: 500, height: 420 };
  const filtered = dropdownPosition(rect, viewport, dropdownContentHeight(popup));
  assert.equal(filtered.top, 265);
  options.scrollHeight = 700;
  options.clientHeight = 95;
  popup.scrollHeight = popup.clientHeight = 145;
  popup.offsetHeight = 147;
  const restored = dropdownPosition(rect, viewport, dropdownContentHeight(popup));
  assert.equal(restored.top, 8);
  assert.equal(restored.maxHeight, 207);
});

const bundled = await build({ stdin: { contents: `
  import React from 'react'; import { renderToStaticMarkup as render } from 'react-dom/server';
  import { AvatarPicker } from './apps/desktop/components/PixelAvatar.jsx';
  import EmployeeForm, { TemplateDefaultsForm } from './apps/desktop/EmployeeForm.jsx';
  import { Modal } from './apps/desktop/ui.jsx';
  import { preview } from './apps/desktop/api.js';
  export const avatars = render(<AvatarPicker value={{}} />);
  const data = preview;
  export const employee = render(<EmployeeForm data={data} employee={{ id: 'test', name: 'Test' }} />);
  export const defaults = render(<TemplateDefaultsForm data={data} template={{ key: 'test', name: '模板' }} />);
  export const confirmation = render(<Modal title="允许下载文件副本？"><p>确认内容</p><button>允许下载</button></Modal>);
`, resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'jsx' }, jsx: 'automatic', bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external' });
const module = { exports: {} };
runInNewContext(bundled.outputFiles[0].text, { module, exports: module.exports, require: createRequire(import.meta.url), window: {}, console });

test('avatar picker provides ten visually named presets with no profession labels or role tooltips', () => {
  const { avatars } = module.exports;
  assert.equal((avatars.match(/aria-label="像素头像 \d+"/g) ?? []).length, 10);
  assert.doesNotMatch(avatars, /管家|统筹|设计师|工程师|测试师|审查员|研究员|分析师|整理员|伙伴/);
  assert.match(avatars, /导入自定义头像/);
  assert.match(avatars, /--avatar-tone:/);
});

test('employee and template forms retain the confirmation body wrapper without skill assignments', () => {
  for (const markup of [module.exports.employee, module.exports.defaults]) {
    assert.doesNotMatch(markup, /会用的技能|技能调用方式|multi-select/);
    assert.match(markup, /<div class="modal-body"><fieldset[^>]*class="modal-fieldset">/);
    assert.doesNotMatch(markup, /<fieldset[^>]*class="modal-body"/);
    assert.doesNotMatch(markup, /skill-chips|按模型实际能力生效/);
  }
  assert.match(module.exports.confirmation, /class="modal-body modal-content"><p>确认内容/);
  const permissions = module.exports.employee;
  assert.match(permissions, /aria-label="权限说明"[^>]*aria-describedby="([^"]+)"[^>]*aria-expanded="false"[^>]*>\?<\/button><span id="\1"[^>]*role="tooltip"[^>]*popover="manual"/);
  assert.equal(permissions.match(/项目文件夹内自动读写文件/g)?.length, 1);
  assert.doesNotMatch(permissions, /class="project-limit"/);
});

test('all reusable dropdowns use native top layer and scoped viewport positioning', async () => {
  const source = await readFile(new URL('../apps/desktop/components/Select.jsx', import.meta.url), 'utf8');
  assert.equal((source.match(/popover="manual"/g) ?? []).length, 4);
  assert.equal((source.match(/useDropdownSurface\(open, trigger, menu, close/g) ?? []).length, 4);
  assert.match(source, /popup\.showPopover\(\)/);
  assert.match(source, /dropdownPosition\(rect/);
  assert.match(source, /document\.addEventListener\('scroll', scroll, true\)/);
  assert.match(source, /window\.addEventListener\('resize', position\)/);
  assert.match(source, /observer\.disconnect\(\)/);
});
