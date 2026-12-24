import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { transform } from 'esbuild';
import * as jsxRuntime from 'react/jsx-runtime';

const source = await readFile(new URL('../apps/desktop/components/AppShell.jsx', import.meta.url), 'utf8');
const { code } = await transform(source, { loader: 'jsx', jsx: 'automatic', format: 'cjs' });

// Exercise the component's event handlers across renders without a browser or a real profile.
function mount(localStorage) {
  const state = [], module = { exports: {} };
  let cursor;
  function useState(initial) {
    const index = cursor++;
    if (!(index in state)) state[index] = typeof initial === 'function' ? initial() : initial;
    return [state[index], value => { state[index] = typeof value === 'function' ? value(state[index]) : value; }];
  }
  const modules = { react: { useState }, 'react/jsx-runtime': jsxRuntime };
  runInNewContext(code, { module, window: { localStorage }, require: name => modules[name] });
  return () => {
    cursor = 0;
    const shell = module.exports.default({});
    const handle = shell.props.children.find(child => child?.props.role === 'separator').props;
    assert.equal(shell.props.style['--sidebar-expanded-width'], `${handle['aria-valuenow']}px`);
    return handle;
  };
}

function storage(saved = null) {
  const writes = [];
  return {
    writes,
    getItem: key => key === 'crewlink.sidebarWidth' ? saved : null,
    setItem(key, value) { assert.equal(key, 'crewlink.sidebarWidth'); writes.push(value); saved = value; },
  };
}

test('sidebar drag preserves the grab offset, clamps the preview and persists only the release position', () => {
  const store = storage(), handle = mount(store), captured = [];
  const currentTarget = { setPointerCapture: id => captured.push(id), checkVisibility: () => true };
  const pointer = { currentTarget, pointerId: 7, button: 0, clientX: 226 };
  assert.equal(handle()['aria-valuenow'], 220);
  handle().onPointerDown({ ...pointer, button: 2 });
  handle().onPointerDown(pointer);
  handle().onPointerDown({ ...pointer, pointerId: 8 });
  assert.deepEqual(captured, [7]);
  handle().onPointerMove({ ...pointer, clientX: 0 });
  assert.equal(handle()['aria-valuenow'], 210);
  handle().onPointerMove({ ...pointer, clientX: 600 });
  assert.equal(handle()['aria-valuenow'], 420);
  handle().onPointerMove({ ...pointer, clientX: 318 });
  handle().onPointerUp({ ...pointer, type: 'pointerup', pointerId: 8 });
  assert.equal(handle()['aria-valuenow'], 312);
  assert.deepEqual(store.writes, []);
  handle().onPointerUp({ ...pointer, type: 'pointerup', clientX: 329 });
  assert.equal(handle()['aria-valuenow'], 323);
  assert.deepEqual(store.writes, ['323']);
  assert.equal(mount(store)()['aria-valuenow'], 323);
});

test('cancellation, lost capture and release after collapsing preserve the last expanded width', () => {
  const store = storage('314'), handle = mount(store);
  const currentTarget = { setPointerCapture() {}, checkVisibility: () => false };
  const pointer = { currentTarget, pointerId: 1, button: 0, clientX: 314 };
  for (const [handler, type] of [['onPointerCancel', 'pointercancel'], ['onLostPointerCapture', 'lostpointercapture'], ['onPointerUp', 'pointerup']]) {
    handle().onPointerDown(pointer);
    handle().onPointerMove({ ...pointer, clientX: 382 });
    assert.equal(handle()['aria-valuenow'], 382);
    handle()[handler]({ ...pointer, type, clientX: 64 });
    assert.equal(handle()['aria-valuenow'], 314);
    assert.deepEqual(store.writes, []);
  }
});

test('focusable vertical separator handles arrow keys, Home and double-click within the same bounds', () => {
  const store = storage('418'), handle = mount(store);
  assert.equal(handle().tabIndex, 0);
  assert.equal(handle()['aria-orientation'], 'vertical');
  assert.equal(handle()['aria-valuemin'], 210);
  assert.equal(handle()['aria-valuemax'], 420);
  function press(key) {
    let prevented = false;
    handle().onKeyDown({ key, preventDefault() { prevented = true; } });
    return prevented;
  }
  assert.equal(press('Tab'), false);
  assert.equal(press('ArrowRight'), true);
  assert.equal(handle()['aria-valuenow'], 420);
  press('ArrowLeft');
  assert.equal(handle()['aria-valuenow'], 416);
  press('Home');
  assert.equal(handle()['aria-valuenow'], 220);
  for (let i = 0; i < 4; i++) press('ArrowLeft');
  assert.equal(handle()['aria-valuenow'], 210);
  handle().onDoubleClick();
  assert.equal(handle()['aria-valuenow'], 220);
  assert.equal(mount(store)()['aria-valuenow'], 220);
});

test('invalid or unavailable storage cannot break resizing or inject a layout value', () => {
  for (const [saved, expected] of [['', 220], ['  ', 220], ['300px', 220], ['Infinity', 220], ['40', 210], ['600', 420]]) {
    assert.equal(mount(storage(saved))()['aria-valuenow'], expected);
  }
  const unavailable = () => { throw new Error('storage unavailable'); };
  const handle = mount({ getItem: unavailable, setItem: unavailable });
  assert.equal(handle()['aria-valuenow'], 220);
  handle().onKeyDown({ key: 'ArrowRight', preventDefault() {} });
  assert.equal(handle()['aria-valuenow'], 224);
});
