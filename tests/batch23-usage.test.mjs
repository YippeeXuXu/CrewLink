import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';

async function renderUsage(rows) {
  const result = await build({ stdin: { loader:'jsx', contents: `import React from 'react'; import {renderToStaticMarkup} from 'react-dom/server'; import UsagePanel from './apps/desktop/UsagePanel.jsx'; export const html=renderToStaticMarkup(<UsagePanel usage={{totals:{},byEmployee:${JSON.stringify(rows)},dailySeries:[]}} />);`, resolveDir:fileURLToPath(new URL('..',import.meta.url)) },bundle:true,write:false,format:'cjs',platform:'node',jsx:'automatic' });
  const module={exports:{}}; runInNewContext(result.outputFiles[0].text,{module,exports:module.exports,require: (await import('node:module')).createRequire(import.meta.url),process,TextEncoder,TextDecoder,Buffer,setTimeout,clearTimeout,queueMicrotask});return module.exports.html;
}
test('usage renders proportional labelled bars, including small positive usage, without treemap', async()=>{
  const html=await renderUsage([{employeeId:'a',name:'阿桉',totalTokens:200,sharePct:80},{employeeId:'b',name:'小白',totalTokens:50,sharePct:20}]);
  assert.match(html,/<details class="settings-disclosure usage-details"><summary><strong>员工用量明细 · 2 项<\/strong><\/summary>/);
  assert.doesNotMatch(html,/heatmap-scroll|usage-bar-scroll/);
  assert.match(html,/Token 用量柱状图/);assert.match(html,/class="usage-bar"/);assert.match(html,/--bar-height:100%/);assert.match(html,/--bar-height:25%/);assert.doesNotMatch(html,/usage-treemap/);
});
test('U-193 · 日期行与热力图共用按周自适应的列宽和间距，热格保持方形，开关居中',async()=>{
 const css=await readFile(new URL('../apps/desktop/styles.css',import.meta.url),'utf8');
 const grid = css.match(/\.heatmap-grid\s*\{([^}]+)\}/)[1];
 const dates = css.match(/\.heatmap-dates\s*\{([^}]+)\}/)[1];
 assert.match(grid,/grid-template-rows:\s*repeat\(7,auto\)/);
 for (const rule of [dates,grid]) {
   assert.match(rule,/grid-template-columns:\s*repeat\(var\(--heatmap-weeks,52\),minmax\(0,1fr\)\)/);
   assert.match(rule,/gap:\s*var\(--heatmap-gap\)/);
 }
 assert.match(css,/\.heat-cell\s*\{[^}]*width:100%;[^}]*height:auto;[^}]*aspect-ratio:1/);
 assert.match(css,/input\[role='switch'\]::before\s*\{[^}]*position:absolute;[^}]*top:2px;[^}]*left:2px/);
});

test('U-145 counts each model attempt once with distinct missing, partial and genuine zero usage',async()=>{
  const {UsageLedger}=await import('../packages/runtime/usage-ledger.mjs');
  const ledger=new UsageLedger(), actor={kind:'local-owner',callerId:'owner'};
  try {
    for (const [id,purpose,model,input,output,read,write] of [
      ['retry','main','primary',null,null,null,null],['main','main','primary',10,2,3,4],
      ['helper','helper','support',0,0,0,0],['compact','compact','compact-model',5,null,1,null],
      ['missing','main','unknown',null,null,null,null],
    ]) {
      const attempt=ledger.beginAttempt({employeeId:'staff',runId:'run',attemptId:id,provider:'local',model,purpose},actor);
      ledger.finishAttempt(attempt.attemptId,{status:input==null?'unavailable':'provider_reported',
        outcome:id==='retry'?'failed':'succeeded',inputTokens:input,outputTokens:output,cacheReadTokens:read,cacheWriteTokens:write},actor);
    }
    const summary=ledger.summary(), rows=summary.byModel;
    assert.deepEqual(summary.totals,{requestCount:5,totalTokens:25,inputTokens:15,outputTokens:2,cachedTokens:4,missingCount:3,unreportedCount:2});
    assert.equal(summary.byEmployee[0].totalTokens,25);
    assert.deepEqual(rows.map(row=>[row.modelId,row.totalTokens,row.requestCount,row.missingCount]),[
      ['primary',19,2,1],['support',0,1,0],['compact-model',6,1,1],['unknown',null,1,1]]);
    assert.equal(rows[2].outputTokens,null);
    const projection=ledger.aggregate({payload:{by:'model'}}).body;
    assert.equal(projection.totals.tokens,25);
    assert.equal(projection.totals.missing_count,3);
    assert.equal(projection.rows.find(row=>row.model==='support').counted_only,false);
    assert.equal(projection.rows.find(row=>row.model==='unknown').tokens,null);
    const html=await renderUsage(rows);
    assert.match(html,/1 次部分缺失/);
    assert.match(html,/1 次未报告/);
    assert.match(html,/>0 Token</);
    assert.match(html,/>未报告</);
  } finally {ledger.close();}
});
