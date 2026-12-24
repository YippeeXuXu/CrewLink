import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { reduceRunEvent, terminalStatuses } from '../apps/desktop/chat-state.js';
import { targetsAreBusy } from '../apps/desktop/use-chat-outbox.js';

test('U-207 · 独立运行的状态条按人列出，结束一条后仅保留另一条，迟到事件不会复活旧任务', async () => {
  const result = await build({
    entryPoints:[fileURLToPath(new URL('../apps/desktop/components/LiveActivityPopover.jsx',import.meta.url))],
    bundle:true,write:false,platform:'node',format:'cjs',packages:'external',jsx:'automatic',
  });
  const module = { exports:{} };
  runInNewContext(result.outputFiles[0].text,{module,exports:module.exports,require:createRequire(import.meta.url),window:{}});
  const employees = [{id:'a',name:'Ethan'},{id:'b',name:'Alex'}];
  let runs = {};
  const update = (id, event) => {
    runs = reduceRunEvent(runs, { roomId:'project', runId:'run-'+id, chainRootId:'chain-'+id, employeeId:id, ...event });
  };
  const draw = () => renderToStaticMarkup(createElement(module.exports.default, {
    group:true, employees, runs:Object.values(runs).filter(run=>!terminalStatuses.has(run.status)),
  }));
  update('a',{type:'activity',phase:'compacting',rootEmployeeIds:['b']});
  assert.equal(targetsAreBusy(runs,'project',['b']),false);
  assert.equal(targetsAreBusy(runs,'project',['b','a']),true);
  assert.equal(targetsAreBusy(runs,'other',['a']),false);
  update('b',{type:'activity',phase:'typing'});
  update('b',{type:'text_delta',delta:'第二份已完成'});
  const html = draw();
  assert.match(html,/class="activity-label"[^>]*>Ethan、Alex 工作中/);
  assert.match(html,/aria-label="选择要停止的员工"/);
  for (const {name} of employees) assert.ok(html.includes(`aria-label="停止${name}的当前工作和相关接力"`));
  assert.match(html,/正在整理上下文…/);
  assert.match(html,/第二份已完成/);
  update('a',{type:'run_status',status:'cancelled'});
  update('a',{type:'text_delta',delta:'已停止的草稿'});
  const remaining = draw();
  assert.doesNotMatch(remaining,/Ethan|选择要停止的员工|已停止的草稿/);
  assert.match(remaining,/title="停止Alex的当前工作和相关接力"/);
  assert.equal(targetsAreBusy(runs,'project',['a']),false);
  assert.equal(targetsAreBusy(runs,'project',['b']),true);
  update('b',{type:'run_status',status:'committed'});
  assert.equal(draw(),'');
});
