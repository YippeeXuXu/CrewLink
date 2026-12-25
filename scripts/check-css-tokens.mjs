import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parse } from '@babel/parser';
import { traverseFast } from '@babel/types';
import postcss from 'postcss';

const root = fileURLToPath(new URL('../apps/desktop/', import.meta.url));
async function files(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  return (await Promise.all(entries.map(entry => entry.isDirectory() ? files(`${dir}/${entry.name}`) : /\.(css|jsx?)$/.test(entry.name) ? [`${dir}/${entry.name}`] : []))).flat();
}
const sizes = new Map([['--fs-xs', 12], ['--fs-sm', 13], ['--fs-md', 14], ['--fs-lg', 17], ['--fs-xl', 20], ['--fs-display', 24], ['--fs-stat', 28]]);
const radii = new Map(Object.entries({ xs: 6, sm: 8, md: 10, lg: 14, xl: 18, full: 999 }).map(([key, value]) => [`--ui-r-${key}`, value]));
const aliases = new Map(['sm', 'md', 'lg', 'xl'].map(key => [`--r-${key}`, `--ui-r-${key}`]));
const scale = new Map([...sizes, ...radii, ...[1,2,3,4,5,6,8,10].map(n => [`--ui-space-${n}`, 4*n]),
  ['--ui-h-sm', 28], ['--ui-h-md', 34], ['--ui-h-lg', 40]]);
const themes = { light: new Map(), dark: new Map(), system: new Map() };
function luminance(hex) {
  const channels = hex.slice(1).match(/../g).map(pair => parseInt(pair, 16) / 255)
    .map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
}
function checkContrast(name, foreground, background) {
  if (![foreground, background].every(color => /^#[0-9a-f]{6}$/i.test(color))) {
    errors.push(`${name}: expected two opaque sRGB hex colors`);
    return;
  }
  const a = luminance(foreground), b = luminance(background);
  const ratio = (Math.max(a,b) + 0.05) / (Math.min(a,b) + 0.05);
  console.log(`${name}: ${ratio.toFixed(2)}:1`);
  if (ratio < 4.5) errors.push(`${name}: contrast below 4.5:1`);
}
const errors = [], seenSizes = new Set(), seenRadii = new Set(), definitions = new Set();
let below12 = 0;
const filesToCheck = await files(root);
const sources = filesToCheck.filter(file => file.endsWith('.css'));
const scripts = filesToCheck.filter(file => /\.jsx?$/.test(file));
const icons = new Map();
const retired = /(?:^|[.\s])(?:info-tooltip|heatmap-scroll|usage-bar-scroll|asr-privacy|mcp-actions)(?![\w-])/;
const gridUsers = new Map([['SchedulesPanel.jsx','settings-card-grid'], ['SkillsPanel.jsx','catalog-grid'], ['Team.jsx','catalog-grid']]);
const classNames = element => {
  const value = element.attributes.find(attr => attr.name?.name === 'className')?.value;
  const literal = value?.value ?? value?.expression?.value;
  return typeof literal === 'string' ? literal.split(/\s+/) : [];
};
let modalBody = false;
let nativeSelects = 0;
for (const file of scripts) {
  const path = file.slice(root.length + 1);
  const ast = parse(await readFile(file, 'utf8'), { sourceType: 'module', plugins: ['jsx'], sourceFilename: path });
  traverseFast(ast, node => {
    if (node.type === 'JSXElement') {
      const element = node.openingElement, tag = element.name.name, classes = classNames(element);
      const has = key => element.attributes.some(attr => attr.name?.name === key);
      const report = reason => errors.push(path + ':' + node.loc.start.line + ': ' + reason);
      if (classes.some(name => retired.test(name))) report('retired helper or scroll wrapper, use shared controls');
      if (classes.includes('settings-pane') && has('data-form')) report('use the shared settings content width');
      const grid = gridUsers.get(path);
      const listClass = element.attributes.find(attr => attr.name?.name === 'listClass')?.value?.value;
      if (grid && (classes.includes(grid) || (tag === 'TemplateBrowser' && listClass?.split(' ').includes(grid)))) gridUsers.delete(path);
      const open = element.attributes.find(attr => attr.name?.name === 'open');
      if (classes.includes('settings-disclosure') && (tag !== 'details' || (open && open.value?.expression?.value !== false)))
        report('settings details must start collapsed');
      if (tag === 'fieldset' && classes.includes('modal-body')) report('only the outer div may scroll');
      if (path === 'ui.jsx' && tag === 'div' && classes.includes('modal-body')) {
        modalBody ||= node.children.some(({ openingElement: child }) => child?.name.name === 'fieldset'
          && classNames(child).includes('modal-fieldset') && child.attributes.some(attr => attr.name?.name === 'disabled'));
      }
    }
    const label = node.type === 'JSXText' ? node.value :
      node.type === 'JSXAttribute' && ['aria-label','label','title','placeholder'].includes(node.name.name) ? node.value?.value : '';
    if (/模型组合|项目房主|\b(?:Bot|DS|approval\/required)\b|\b[a-z]+(?:_[a-z]+)+\b/.test(label))
      errors.push(path + ':' + node.loc.start.line + ': translate internal UI labels');
    if (node.type === 'JSXOpeningElement' && node.name.name === 'select') {
      nativeSelects++;
      errors.push(`${path}:${node.loc.start.line}: replace native <select> with a shared Select.jsx component`);
    }
    if (path !== 'settings-search.js' || node.type !== 'VariableDeclarator' || !['profileEntry','settingsSections','advancedSections'].includes(node.id.name)) return;
    const expected = { profileEntry: 1, settingsSections: 3, advancedSections: 5 }[node.id.name];
    const entries = expected === 1 ? [node.init] : node.init?.elements ?? [];
    if (entries.length !== expected) errors.push(node.id.name + ': expected ' + expected + ' navigation entries');
    for (const section of entries) {
      const fields = section?.properties ?? [];
      const read = key => fields.find(field => field.key?.name === key)?.value?.value;
      const icon = read('icon'), label = read('label');
      const location = `${path}:${section?.loc.start.line ?? node.loc.start.line}`;
      if (!label || !icon) errors.push(`${location}: settings sections require literal labels and icons`);
      else if (icons.has(icon)) errors.push(`${location}: duplicate settings icon "${icon}" for ${icons.get(icon)} and ${label}`);
      else icons.set(icon, label);
    }
  });
}
for (const [path, grid] of gridUsers) errors.push(path + ': use .' + grid);
if (!modalBody) errors.push('ui.jsx: expected div.modal-body > fieldset.modal-fieldset[disabled]');
if (icons.size !== 9) errors.push('settings-search.js: expected 8 distinct section icons and a unique profile edit icon');
console.log(`UI audit: ${scripts.length} JS/JSX files, native <select>: ${nativeSelects}, unique settings icons: ${icons.size}`);
const gridColumns = new Set(), weekTracks = new Set();
let catalogGrid = false, catalogScroll = false, sharedWidth = false, sharedControls = false, modalScroll = false, skillSummary = false;
for (const file of sources) {
  const css = postcss.parse(await readFile(file, 'utf8'), { from: file });
  css.walkRules(rule => {
    const selectors = rule.selectors;
    if (retired.test(rule.selector) || /\[data-form\b/.test(rule.selector))
      errors.push('styles.css:' + rule.source.start.line + ': retired layout selector ' + rule.selector);
    if (selectors.some(s => s.startsWith('input:')) && selectors.includes('textarea') && selectors.includes('.select-trigger'))
      sharedControls ||= ['background','border','border-radius'].every(prop => rule.nodes.some(n => n.prop === prop));
  });
  css.walkDecls(decl => {
    const location = `${file.slice(root.length + 1)}:${decl.source.start.line}`;
    const { prop, parent } = decl, value = decl.value.replace(/\s+/g, '');
    const selectors = parent.selectors ?? [];
    const fail = message => errors.push(location + ': ' + message);
    if (prop === '--settings-content-width' && (parent.selector !== ':root' || value !== '680px'))
      fail('define --settings-content-width once on :root at 680px');
    if (prop === 'overflow-x' && /^(auto|scroll)$/.test(value)) {
      if (parent.selector === '.catalog-filters' && value === 'auto') catalogScroll = true;
      else fail('reflow content instead of horizontal scrolling');
    }
    if (prop === 'grid-template-columns' && parent.selector === '.catalog-grid' && parent.parent.type === 'root')
      catalogGrid = value === 'repeat(auto-fill,minmax(260px,1fr))';
    for (const selector of selectors) {
      if (selector === '.skill-description' && prop === '-webkit-line-clamp') skillSummary = value === '2';
      if (/^\.(?:settings-(?:pane|body|main)|general-settings|profile-settings|profile-spaces|(?:skills|schedule|usage|knowledge|exchange|companion|mcp)-panel)$/.test(selector)
          && prop === 'max-width' && !['100%', 'none', 'var(--settings-content-width)'].includes(value))
        fail('remove the per-page settings width cap');
      if (/^\.settings-pane\s*>/.test(selector) && /^(max-)?width$/.test(prop)) {
        if (value !== 'var(--settings-content-width)') fail('use the shared settings width');
        else sharedWidth = true;
      }
      if (/^\.(?:heatmap-(calendar|grid|dates|body)|usage-(heatmap|bar-chart|bars))$/.test(selector) &&
          ((prop === 'min-width' && value !== '0') || (/^overflow(-x)?$/.test(prop) && /auto|scroll|hidden|clip/.test(value))))
        fail('data views must fit their container');
      if (prop === 'grid-template-columns') {
        if (selector === '.heatmap-grid' || selector === '.heatmap-dates') {
          if (/^repeat\(var\(--heatmap-weeks(?:,\d+)?\),minmax\(0,1fr\)\)$/.test(value)) weekTracks.add(selector);
          else fail('use one flexible track per week');
        }
        if (selector === '.settings-card-grid') {
          const count = /^repeat\(([123]),minmax\(0,1fr\)\)$/.exec(value)?.[1] ?? (value === 'minmax(0,1fr)' ? '1' : '');
          if (count && (count === '3' ? parent.parent.type === 'root' : parent.parent.name === 'container')) gridColumns.add(count);
          else fail('use the shared three-column grid and container breakpoints');
        }
      }
      if (/^overflow(-[xy])?$/.test(prop) && /auto|scroll/.test(value)) {
        if (/(?:^|[\s>])(?:fieldset|\.modal-fieldset)(?::[\w-]+)?$/.test(selector)) fail('fieldset cannot own scrolling');
        if (selector === '.modal-body' && prop === 'overflow-y') modalScroll = true;
      }
    }
    const expected = scale.get(decl.prop);
    if (aliases.has(decl.prop)) {
      definitions.add(decl.prop);
      if (decl.value !== `var(${aliases.get(decl.prop)})`) errors.push(`${location}: incorrect radius alias ${decl.prop}`);
    }
    if (decl.prop.startsWith('--') && decl.parent.selector?.startsWith(':root')) {
      const selector = decl.parent.selector;
      const system = decl.parent.parent.name === 'media' && /prefers-color-scheme:\s*dark/.test(decl.parent.parent.params);
      const theme = system ? themes.system : /data-theme=['"]dark['"]/.test(selector) ? themes.dark : themes.light;
      if (theme.has(decl.prop)) errors.push(`${location}: duplicate theme token ${decl.prop}`);
      theme.set(decl.prop, decl.value);
    }
    if (expected !== undefined) {
      definitions.add(decl.prop);
      if (decl.value !== `${expected}px`) errors.push(`${location}: ${decl.prop} must be ${expected}px`);
    }
    if (decl.prop === 'font' && decl.value !== 'inherit') errors.push(`${location}: use font-size tokens instead of font shorthand`);
    if (decl.prop !== 'font-size' && !/border(?:-(?:top|bottom)-(?:left|right))?-radius/.test(decl.prop)) return;
    const font = decl.prop === 'font-size', tokens = font ? sizes : radii;
    const token = /^var\((--[\w-]+)\)$/.exec(decl.value)?.[1];
    const pixels = tokens.get(aliases.get(token) ?? token);
    if (font && /^(?:\d*\.)?\d+px$/.test(decl.value) && parseFloat(decl.value) < 12) below12++;
    if (pixels === undefined || (font && pixels > 20)) errors.push(`${location}: ${decl.prop}: ${decl.value} is outside the token scale`);
    else (font ? seenSizes : seenRadii).add(pixels);
  });
}
if (!themes.light.has('--settings-content-width') || !sharedWidth) errors.push('Missing common settings content width');
if (!sharedControls || !modalScroll) errors.push('Missing shared input surface or modal body scroll');
if (!catalogGrid || !catalogScroll) errors.push('Missing 260px catalog grid or horizontal category strip');
if (weekTracks.size !== 2 || gridColumns.size !== 3 || !skillSummary) errors.push('Missing aligned heatmap, responsive 3/2/1 grid or two-line skill summary');
for (const token of [...scale.keys(), ...aliases.keys()]) if (!definitions.has(token)) errors.push(`Missing token ${token}`);
for (const token of new Set([...themes.dark.keys(), ...themes.system.keys()])) {
  if (themes.dark.get(token) !== themes.system.get(token)) errors.push(`Dark theme mismatch for ${token}`);
}
for (const [name, overrides] of Object.entries(themes)) {
  const palette = new Map([...themes.light, ...overrides]);
  for (const token of ['bg','surface','sunken','accent','accent-strong','accent-text']) {
    if (palette.get(`--${token}`) !== `var(--ui-${token})`) errors.push(`${name}: incorrect --${token} mapping`);
  }
  checkContrast(`${name} accent/white`, palette.get('--ui-accent'), '#FFFFFF');
  for (const surface of ['bg','surface','sunken','selected']) {
    for (const foreground of ['text','text-2','accent-text','success-text','warning-text','danger-text'])
      checkContrast(`${name} ${foreground}/${surface}`,palette.get(`--ui-${foreground}`),palette.get(`--ui-${surface}`));
  }
  const soft = palette.get('--ui-accent-soft');
  const rgba = soft.match(/^rgba\(([\d., ]+)\)$/)?.[1].split(',').map(Number);
  const softSurface = rgba ? '#' + palette.get('--ui-surface').slice(1).match(/../g).map((hex, i) =>
    Math.round(rgba[i] * rgba[3] + parseInt(hex, 16) * (1 - rgba[3])).toString(16).padStart(2, '0')).join('') : soft;
  checkContrast(`${name} accent-text/accent-soft`, palette.get('--ui-accent-text'), softSurface);
  const expected = name === 'light' ? ['#F9F9FA','#FFFFFF','#F2F2F3','#EAEAEC','#3451BE'] : ['#19191B','#1E1E20','#2C2C2F','#323235','#9BAEFF'];
  ['bg','surface','sunken','selected','accent-text','accent','accent-strong'].forEach((key, i) => {
    if (palette.get(`--ui-${key}`)?.toUpperCase() !== [...expected,'#4361EE','#3B58DB'][i]) errors.push(`${name}: incorrect --ui-${key}`);
  });
}
console.log(`CSS audit: ${sources.length} file(s), font sizes [${[...seenSizes].sort((a,b)=>a-b)}], radii [${[...seenRadii].sort((a,b)=>a-b)}], font-size <12px: ${below12}`);
if (errors.length) { console.error(errors.join('\n')); process.exitCode = 1; }
else console.log('PASS: Design System 2.0 scales, contrast, settings layout, controls and scroll ownership.');
