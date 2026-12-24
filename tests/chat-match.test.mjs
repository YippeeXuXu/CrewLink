import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { locateText } from '../apps/desktop/use-chat-reading.js';
import { searchPreviewText } from '../packages/shared/search-preview.js';

test('search scrolls the first visible text range across inline nodes to the upper third', t=>{
  const nodes=[{data:'开头紫藤'},{data:'计划，紫藤计划'}];
  const range={setStart(node,index){assert.equal(node,nodes[0]);assert.equal(index,2);},
    setEnd(node,index){assert.equal(node,nodes[1]);assert.equal(index,2);},
    getClientRects:()=>[{top:1100,height:20}]};
  globalThis.NodeFilter={SHOW_TEXT:4};
  globalThis.document={createTreeWalker(){let i=0;return {nextNode:()=>nodes[i++]};},createRange:()=>range};
  t.after(()=>{delete globalThis.document;delete globalThis.NodeFilter;});
  const element={clientHeight:600,scrollTop:110,getBoundingClientRect:()=>({top:50})};
  const article={querySelector:()=>({})};
  assert.equal(locateText(element,article,'紫藤计划'),range);
  assert.equal(element.scrollTop,960);
  assert.equal(locateText(element,article,'附件'),undefined);
  assert.equal(element.scrollTop,960);
});

test('process stays legible and incoming bubbles keep their outline and shared insets',()=>{
  const css=readFileSync(new URL('../apps/desktop/styles.css',import.meta.url),'utf8');
  assert.match(css,/\.message-actions button \{ color:var\(--ui-text-2\); opacity:1;/);
  assert.match(css,/\.bubble \{[^}]*padding:var\(--ui-space-2\) var\(--ui-space-3\);[^}]*background:var\(--ui-surface\); border:1px solid var\(--ui-border\)/);
  assert.match(css,/\.mine \.bubble \{ background:var\(--ui-sunken\); border:0;/);
  assert.doesNotMatch(css,/\.message:not\(\.mine\) \.bubble\s*\{[^}]*(?:background:none|border:0)/);
  assert.doesNotMatch(css,/\.message-actions[^{}]*\{[^}]*opacity:\s*0?\./);
});

test('preview removes only Han spacing at inline markdown boundaries',()=>{
  assert.equal(searchPreviewText('**上海** 和杭州 **SKU** 123 ¥ 30'), '上海和杭州 SKU 123 ¥ 30');
});
