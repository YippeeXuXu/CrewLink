import { build } from 'esbuild';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { outboxHandlers } from '../../electron/outbox-routes.mjs';

const hooks = `
let cells = [], cursor = 0, effects = [], dirty = false;
export function begin() { cursor = 0; dirty = false; }
export function changed() { return dirty; }
export function flush() { const jobs = effects; effects = []; for (const job of jobs) job(); }
export function dispose() { for (const cell of cells) cell?.cleanup?.(); }
export function useState(initial) { const i = cursor++; if (!(i in cells)) cells[i] = { value: typeof initial === 'function' ? initial() : initial }; return [cells[i].value, next => { const value = typeof next === 'function' ? next(cells[i].value) : next; if (value !== cells[i].value) { cells[i].value = value; dirty = true; } }]; }
export function useRef(initial) { const i = cursor++; if (!(i in cells)) cells[i] = { current: initial }; return cells[i]; }
export function useCallback(fn, deps) { const i = cursor++; if (!cells[i] || deps.some((value, j) => value !== cells[i].deps[j])) cells[i] = { value: fn, deps }; return cells[i].value; }
export function useMemo(fn, deps) { const i = cursor++; if (!cells[i] || deps.some((value, j) => value !== cells[i].deps[j])) cells[i] = { value: fn(), deps }; return cells[i].value; }
export function useEffect(fn, deps) { const i = cursor++, old = cells[i]; if (!old || !deps || deps.some((value, j) => value !== old.deps[j])) { cells[i] = { deps, cleanup: old?.cleanup }; effects.push(() => { cells[i].cleanup?.(); cells[i].cleanup = fn(); }); } }
export const useLayoutEffect = useEffect;
export const Fragment = 'fragment';
`;
const stubs = {
  react: hooks,
  'react/jsx-runtime': `export const Fragment = 'fragment'; export const jsx = (type, props) => ({ type, props }); export const jsxs = jsx;`,
  './api.js': `export const isDesktop = true; export const invoke = (method, payload) => globalThis.probeInvoke(method, payload); export const subscribe = listener => globalThis.attachListener(listener);`,
  './ui.jsx': `export const Avatar = 'avatar', Icon = 'icon', Toast = 'div', Modal = 'modal'; export const errorText = error => error.message;`,
  './components/Select.jsx': `export const ActionMenu='menu', CustomSelect = 'select', MentionMenu = 'mention-menu';`,
  './components/GroupAvatar.jsx': `export default 'group-avatar';`,
  './ChatParts.jsx': `export const AttachmentCard = 'attachment', Message = 'message', LiveActivity = 'activity', InteractionDock = 'dock', SearchPanel = 'search';`,
  './DiscussionPanel.jsx': `export default 'discussion';`, './MeetingPanel.jsx': `export default 'meeting';`, './ImageStudio.jsx': `export default 'image-studio';`,
  './ChatPreferences.jsx': `export const CommandsMenu = 'command-menu', ManageCommands = 'command-editor', PinnedMessages = 'pinned-messages';`,
};
const bundle = await build({ stdin: { contents: `export { default as StewardSetup, WelcomeSteps } from './apps/desktop/StewardSetup.jsx'; import ChatPane, { usePendingConfirmations } from './apps/desktop/ChatPane.jsx'; import { useEffect } from 'react'; export function Fixture(props) { const confirmations = usePendingConfirmations(props.data); useEffect(() => confirmations.load(props.data, props.snapshotRevision ?? confirmations.currentRevision()), [props.data]); return ChatPane({ ...props, confirmations }); } export { begin, flush, changed, dispose } from 'react';`, resolveDir: fileURLToPath(new URL('../..', import.meta.url)) }, bundle: true, write: false, format: 'cjs', jsx: 'automatic', plugins: [{ name: 'chat-flow-fixture', setup(builder) {
  builder.onResolve({ filter: /.*/ }, args => Object.hasOwn(stubs, args.path) ? { path: args.path, namespace: 'fixture' } : undefined);
  builder.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({ contents: stubs[args.path] }));
} }] });
function findAll(tree, predicate, results = []) { if (!tree || typeof tree !== 'object') return results; if (predicate(tree)) results.push(tree); for (const child of [tree.props?.children].flat(Infinity)) findAll(child, predicate, results); return results; }
function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
const plain = value => JSON.parse(JSON.stringify(value));
const writer = { id: 'writer', name: '写作员工', status: 'active' }, designer = { id: 'designer', name: '设计员工', status: 'active' };
const roomA = 'private:local-owner:owner:writer', roomB = 'private:local-owner:owner:designer';
const project = { id: 'project', name: '项目', status: 'active', ownerPrincipalId: 'local-owner:owner', members: [{ principalId: 'local-owner:owner', role: 'coordinator' }, { principalId: 'local:writer', role: 'coordinator' }, { principalId: 'local:designer', role: 'executor' }] };
function harness(t, handler = async method => method === 'chat:listMessages' ? [] : {}, { dataDir, nextProps, ResizeObserver } = {}) {
  const module = { exports: {} }, calls = [], notices = [], listeners = new Set(), timers = new Map();
  let refreshCount = 0, clock = Date.now(), timerId = 0, triggerId = 0;
  if (!dataDir) {
    dataDir = mkdtempSync(join(tmpdir(), 'crewlink-outbox-pane-'));
    t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  }
  const record = (method, payload) => { calls.push({ method, payload: plain(payload) }); return handler(method, payload); };
  const outbox = outboxHandlers({ dataDir, actor: { kind: 'local-owner', callerId: 'owner' }, inspectSubmission: () => ({ status: 'absent' }), steerChat: payload=>record('outbox:steer',payload), sendChat: payload => record('chat:send', payload) });
  const invoke = async (method, payload) => outbox[method] ? outbox[method](plain(payload)) : record(method, payload);
  runInNewContext(bundle.outputFiles[0].text, { module, exports: module.exports, document:{activeElement:null}, ResizeObserver, probeInvoke: invoke, attachListener: listener => { listeners.add(listener); return () => listeners.delete(listener); }, crypto: { randomUUID: () => ++triggerId === 1 ? 'trigger-id' : `trigger-id-${triggerId}` }, window: { crewlink: { getPathForFile: file => `/fixture/${file.name}`, invoke } }, TextEncoder, setInterval: () => 1, clearInterval() {}, Date: class extends Date { static now() { return clock; } }, setTimeout: (callback, delay) => { timers.set(++timerId, { callback, until: clock + delay }); return timerId; }, clearTimeout: id => timers.delete(id) });
  const { Fixture, begin, flush, changed, dispose } = module.exports;
  const props = { selection: { employeeId: 'writer' }, employee: writer, data: { projects: [project], employees: [writer, designer], userProfile: { displayName: '我' }, providerAccounts: [{ id: 'model-account', enabled: true, hasApiKey: true, manualModels: ['model'] }], defaultModelConfig: { providerAccountId: 'model-account', modelId: 'model' }, activeRuns: [], pendingInteractions: [], pendingApprovals: [] }, refresh: async () => { refreshCount++; }, notify: message => notices.push(message), openModels() {} };
  Object.assign(props, nextProps);
  const render = () => { let tree; for (let pass = 0; pass < 20; pass++) { begin(); tree = Fixture(props); flush(); if (!changed()) return tree; } throw new Error('Effects did not settle'); };
  const settle = async () => { await new Promise(setImmediate); return render(); };
  const one = (type, predicate = () => true) => findAll(render(), node => node.type === type && predicate(node))[0];
  const button = label => one('button', node => node.props['aria-label'] === label || [node.props.children].flat(Infinity).includes(label));
  const attachments = () => findAll(render(), node => node.type === 'attachment');
  const emit = event => { for (const listener of [...listeners]) listener(event); render(); };
  const advance = ms => { clock += ms; for (const [id, timer] of [...timers]) if (timer.until <= clock && timers.delete(id)) timer.callback(); render(); };
  const dock = () => one('dock').props;
  const feedback = () => {
    const toast = one('div', node => node.props.className === 'composer-toast confirmation-feedback');
    return toast?.props.children.filter(Boolean).map(child => child.props.children);
  };
  const switchRoom = (selection, employee, project) => { Object.assign(props, { selection, employee, project }); render(); };
  t.after(dispose); render();
  return { props, calls, notices, render, settle, one, button, attachments, emit, dock, feedback, switchRoom, advance, now: () => clock, refreshCount: () => refreshCount, reopen: next => { dispose(); return harness(t, handler, { dataDir, nextProps: next }); } };
}

export { bundle, findAll, deferred, plain, writer, designer, roomA, roomB, project, harness };
