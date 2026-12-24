import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';

const result = await build({
  stdin: { contents: `
    import React from 'react';
    import { renderToStaticMarkup } from 'react-dom/server';
    import Markdown, { safeMarkdownUrl, copyMarkdownCode } from './apps/desktop/components/Markdown.jsx';
    import { messageReferences } from './apps/desktop/message-references.js';
    export const render = (text, files=[], people=[], projects=[]) => renderToStaticMarkup(<Markdown text={text} actions={{match:messageReferences(files,people,projects)}}/>);
    export { safeMarkdownUrl, copyMarkdownCode };
  `, resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'jsx' },
  jsx: 'automatic', bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external',
});
const module = { exports: {} };
runInNewContext(result.outputFiles[0].text, { module, exports: module.exports, require: createRequire(import.meta.url), URL, console, TextEncoder });
const { render, safeMarkdownUrl, copyMarkdownCode } = module.exports;

test('message Markdown renders GFM typography, lists, tasks, tables and copyable fenced code', () => {
  const output = render('# 一级\n\n## 二级\n\n### 三级\n\n#### 四级\n\n**加粗** *斜体* ~~删除~~ `内联`\n\n- 无序\n- 第二项\n\n1. 有序\n2. 第二项\n\n- [ ] 待办\n- [x] 完成\n\n> 引用\n\n---\n\n| 名称 | 状态 |\n| --- | --- |\n| 测试 | 通过 |\n\n```js\nconst safe = "<script>";\n```');
  for (const tag of ['h1', 'h2', 'h3', 'h4', 'strong', 'em', 'del', 'ul', 'ol', 'blockquote', 'hr', 'table', 'th', 'td', 'pre', 'code']) assert.match(output, new RegExp(`<${tag}[\\s/>]`), tag);
  assert.match(output, /type="checkbox"/);
  assert.match(output, /checked=""/);
  assert.match(output, /markdown-code-header/);
  assert.match(output, /aria-label="复制代码"/);
  assert.match(output, /&lt;script&gt;/);
  assert.doesNotMatch(output, /\*\*加粗\*\*|~~删除~~/);
});

test('message Markdown cannot execute raw HTML, fetch remote images or navigate unsafe links', () => {
  const output = render('<script>alert(1)</script>\n\n<img src="https://tracking.example/pixel" onerror="alert(1)">\n\n[危险](javascript:alert%281%29) [文件](file:///etc/passwd) [相对](/private) [安全](https://example.com/docs)\n\n![远程](https://tracking.example/pixel.png)');
  assert.doesNotMatch(output, /<script|<img|<[^>]*onerror=|href="javascript:|href="file:|href="\/private|<[^>]*src=/);
  assert.match(output, /&lt;script&gt;/);
  assert.match(output, /href="https:\/\/example.com\/docs"/);
  assert.match(output, /target="_blank" rel="noopener noreferrer"/);
  assert.match(output, /图片：远程/);
  for (const url of ['javascript:alert(1)', 'data:text/html,test', '//example.com', '/page', 'https://user:pass@example.com', 'https://', null]) assert.equal(safeMarkdownUrl(url), '');
  assert.equal(safeMarkdownUrl('https://example.com/path?q=1'), 'https://example.com/path?q=1');
});

test('streaming Markdown handles empty and incomplete fenced code without throwing', () => {
  for (const text of ['', null, '**', '**正在', '| 列 |\n| --- |', '```js\nconst result =']) assert.match(render(text), /class="message-markdown"/);
  assert.match(render('```js\nconst result ='), /markdown-code-header/);
});

test('U-203: bare URLs stop before Chinese prose and punctuation, leaving the note outside the link', () => {
  const url = 'https://www.court.gov.cn/zixun/xiangqing/233181.html';
  for (const suffix of ['（仅查阅了部分内容）', '更多资料', '𠮷', ...'（），。；：、「」《》！？【】“”‘’…—']) {
    const output = render('资料来源 · ' + url + suffix);
    assert.ok(output.includes(`href="${url}"`), output);
    assert.ok(output.includes(`>${url}<span aria-hidden="true"> ↗</span></a>${suffix}`), output);
  }
  const query = render('http://example.com/a_(b)?q=%E4%B8%AD&n=1#L2，https://example.org/x。');
  assert.match(query, /href="http:\/\/example\.com\/a_\(b\)\?q=%E4%B8%AD&amp;n=1#L2"/);
  assert.match(query, /<\/a>，<a href="https:\/\/example\.org\/x"/);
});

test('U-203: explicit URL delimiters preserve Chinese paths and still reject unsafe targets', () => {
  const url = 'https://example.com/资料（附表）';
  const output = render(`[资料](${url}) <${url}> [危险](javascript:alert(1)) file:///tmp/示例`);
  assert.equal(output.split(`href="${new URL(url).href}"`).length - 1, 2);
  assert.equal((output.match(/<a /g) ?? []).length, 2);
});

test('nested inline formats, escaped markers, HTTPS parentheses and nested lists retain their structure', () => {
  const output = render('**粗体 *斜体*** / *斜体 **粗体*** / ***同时*** / ~~删除 **粗体**~~ / \\*保留\\*\n\n- 一级\n  - 二级 **重点**\n  - 二级二\n- 一级二\n\n3. 第三项\n4. 第四项\n\n[括号](https://example.com/a_(b))');
  assert.match(output, /<strong>粗体 <em>斜体<\/em><\/strong>/);
  assert.match(output, /<em>斜体 <strong>粗体<\/strong><\/em>/);
  assert.match(output, /<strong><em>同时<\/em><\/strong>/);
  assert.match(output, /<del>删除 <strong>粗体<\/strong><\/del>/);
  assert.match(output, /\*保留\*/);
  assert.equal((output.match(/<ul>/g) ?? []).length, 2);
  assert.match(output, /<ol start="3">/);
  assert.match(output, /href="https:\/\/example.com\/a_\(b\)"/);
});

test('tables preserve escaped pipes and inline code pipes and honor alignment', () => {
  const output = render('| 左 | 右 |\n| :--- | ---: |\n| a\\|b | `x|y` |');
  assert.equal((output.match(/<td /g) ?? []).length, 2);
  assert.deepEqual([...output.matchAll(/<td [^>]*data-label="([^"]+)"/g)].map(match=>match[1]), ['左','右']);
  assert.match(output, /a\|b/);
  assert.match(output, /<code>x\|y<\/code>/);
  assert.match(output, /text-align:right/);
});

test('task checkboxes remain read-only and preserve nested formatting and child lists', () => {
  const output = render('- [ ] **待办** 与 *说明*\n  - 子任务\n- [X] ~~完成~~\n- 普通列表');
  assert.equal((output.match(/type="checkbox"/g) ?? []).length, 2);
  assert.equal((output.match(/disabled=""/g) ?? []).length, 2);
  assert.equal((output.match(/checked=""/g) ?? []).length, 1);
  assert.match(output, /<strong>待办<\/strong> 与 <em>说明<\/em>/);
  assert.match(output, /<ul><li>子任务<\/li><\/ul>/);
  assert.match(output, /<del>完成<\/del>/);
});

test('code copy preserves raw text and reports clipboard denial or unavailable clipboard', async () => {
  const text = '<script>\n  const value = "**raw**";\n</script>';
  let copied;
  assert.equal(await copyMarkdownCode(text, { writeText: async value => { copied = value; } }), '已复制');
  assert.equal(copied, text);
  assert.equal(await copyMarkdownCode(text, { writeText: async () => { throw new Error('denied'); } }), '复制失败，请重试');
  assert.equal(await copyMarkdownCode(text, undefined), '复制失败，请重试');
});

test('hard breaks render real line breaks while soft line breaks retain Markdown semantics', () => {
  const output = render('第一行  \n第二行\\\n第三行\n软换行\n\n**粗体内  \n换行**\n\n`代码内  \n不换行`');
  assert.match(output, /第一行<br\/>第二行<br\/>第三行\n软换行/);
  assert.match(output, /<strong>粗体内<br\/>换行<\/strong>/);
  assert.match(output, /<code>代码内   不换行<\/code>/);
  assert.equal((output.match(/<br\/>/g) ?? []).length, 3);
});

test('reference links resolve full, collapsed, shortcut and image references without exposing unsafe URLs', () => {
  const output = render('[**正式链接**][DOC] [doc][] [doc] [不安全][bad] ![封面][pic] [缺失][none]\n\n[doc]: https://example.com/docs "文档"\n[bad]: javascript:alert(1)\n[pic]: https://example.com/pixel.png\n\n```md\n[fake]: https://example.com/ignored\n```\n\n[fake]');
  assert.equal((output.match(/href="https:\/\/example.com\/docs"/g) ?? []).length, 3);
  assert.match(output, /<strong>正式链接<\/strong>/);
  assert.match(output, /<span>不安全<\/span>/);
  assert.match(output, /图片：封面/);
  assert.match(output, /\[缺失\]\[none\]/);
  assert.match(output, /<p>\[fake\]<\/p>/);
  assert.doesNotMatch(output, /<img|href="javascript:|href="https:\/\/example.com\/ignored"/);
});

test('long incomplete punctuation and blank lists complete without quadratic rescanning or loops', () => {
  const started = performance.now();
  const inputs = [
    '['.repeat(25000),
    '['.repeat(12000) + ']'.repeat(12000) + '\n\n[doc]: https://example.com',
    '*a '.repeat(8000),
    '`'.repeat(25000) + 'x',
    'a' + ' '.repeat(25000) + 'z',
    '- 第一项\n' + '\n'.repeat(15000) + '- 第二项',
  ];
  for (const input of inputs) assert.match(render(input), /message-markdown/);
  assert.ok(performance.now() - started < 3000, 'bounded punctuation scans should finish comfortably within three seconds');
});

test('unique active group names with pipes render as chips in prose and inline code only', () => {
  const name = '示例甲方 | 人力资源工作组';
  const project = { id: 'hr', name, status: 'active' };
  const output = render('请进入**' + name + '**或`' + name + '`。\n\n```\n' + name + '\n```', [], [], [project]);
  assert.equal((output.match(/class="message-reference"/g) ?? []).length, 2);
  assert.match(output, /<strong><button[^>]+><svg[^>]*>.*<\/svg><span>示例甲方 \| 人力资源工作组<\/span>/);
  assert.match(output, /<pre><code>示例甲方 \| 人力资源工作组<\/code>/);
  assert.doesNotMatch(render(name, [], [], [project, { ...project, id: 'other' }]), /message-reference/);
  assert.doesNotMatch(render(name, [], [], [{ ...project, status: 'archived' }]), /message-reference/);
});

test('interactive prose matches unique workspace files and people, keeps code literal and opens only web links', () => {
  const output=render('请 @Alex 查看 `报告.docx`、目录/预算.xlsx。http://example.com， [说明](https://example.org) [危险](file:///private)\n\n```js\n@Alex 报告.docx\n```',
    [{path:'目录/报告.docx'},{path:'目录/预算.xlsx'}],[{id:'e',name:'Alex'}]);
  assert.equal((output.match(/class="message-reference"/g)??[]).length,3);
  assert.match(output,/title="目录\/报告.docx"/);
  assert.match(output,/href="http:\/\/example.com\/"/);
  assert.match(output,/href="https:\/\/example.org\/"/);
  assert.doesNotMatch(output,/href="file:/);
  assert.match(output,/<pre><code>@Alex 报告.docx<\/code>/);
  assert.doesNotMatch(render('报告.docx',[{path:'a/报告.docx'},{path:'b/报告.docx'}]),/message-reference/);
  assert.equal(safeMarkdownUrl('http://example.com'),'http://example.com/');
});
