import React, { useEffect, useState } from 'react';
import { copyText } from '../clipboard.js';

import { bareUrlCjkDelimiters, safeExternalUrl as safeMarkdownUrl } from '../../../packages/shared/external-url.js';
import { searchPreviewText } from '../../../packages/shared/search-preview.js';
import { Icon } from '../ui.jsx';
export { safeMarkdownUrl };

function ReferenceChip({ match, open }) {
  const { label, target } = match;
  const icon = target.projectId ? 'team' : target.relPath ? 'file' : null;
  return <button type="button" className="message-reference" title={target.relPath ?? label}
    onClick={() => open(target)}>{icon && <Icon name={icon} size={14}/>}<span>{label}</span></button>;
}

export async function copyMarkdownCode(text, clipboard = globalThis.navigator?.clipboard) {
  try {
    await copyText(text, clipboard);
    return '已复制';
  } catch { return '复制失败，请重试'; }
}

function CodeBlock({ text, language = '代码' }) {
  const [feedback, setFeedback] = useState('');
  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => setFeedback(''), 2200);
    return () => clearTimeout(timer);
  }, [feedback]);
  async function copy() {
    setFeedback(await copyMarkdownCode(text));
  }
  return <div className="markdown-code-block">
    <div className="markdown-code-header"><span>{language}</span><button type="button" onClick={copy} aria-label="复制代码"><span aria-live="polite">{feedback === '已复制' ? '✓ 已复制' : feedback || '复制'}</span></button></div>
    <pre><code>{text}</code></pre>
  </div>;
}

function MarkdownLink({ href, children }) {
  const safeHref = safeMarkdownUrl(href);
  return safeHref ? <a href={safeHref} target="_blank" rel="noopener noreferrer" onClick={event => {
    if (!globalThis.window?.crewlink?.invoke) return;
    event.preventDefault();
    void window.crewlink.invoke('system:openExternal',{url:safeHref}).catch(()=>{});
  }}>{children}<span aria-hidden="true"> ↗</span></a> : <span>{children}</span>;
}

function nextPosition(positions = [], start) {
  let low = 0, high = positions.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (positions[middle] < start) low = middle + 1;
    else high = middle;
  }
  return positions[low] ?? -1;
}

// Index unmatched punctuation once: incomplete streamed links must not rescan
// the entire remaining message for every opening bracket or emphasis marker.
function inlinePositions(text) {
  const pairs = new Map(), delimiters = new Map(), ticks = new Map();
  const brackets = [], parentheses = [];
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === '\\') { index++; continue; }
    if (char === '[') brackets.push(index);
    else if (char === ']' && brackets.length) pairs.set(brackets.pop(), index);
    else if (char === '(') parentheses.push(index);
    else if (char === ')' && parentheses.length) pairs.set(parentheses.pop(), index);
    if (!'*_~`'.includes(char)) continue;
    let end = index + 1;
    while (text[end] === char) end++;
    const length = end - index;
    if (char === '`') {
      if (!ticks.has(length)) ticks.set(length, []);
      ticks.get(length).push(index);
    } else if (index && !/\s/.test(text[index - 1])) {
      for (const size of char === '~' ? [2] : [1, 2, 3]) {
        if (length < size || size === 1 && length % 2 === 0) continue;
        const marker = char.repeat(size);
        if (!delimiters.has(marker)) delimiters.set(marker, []);
        delimiters.get(marker).push(end - size);
      }
    }
    index = end - 1;
  }
  return { pairs, delimiters, ticks, lastHtmlClose: text.lastIndexOf('>') };
}

// Balanced parentheses allow ordinary HTTPS URLs without truncating their path.
function readLink(text, start, positions, references) {
  const image = text[start] === '!';
  const open = start + (image ? 1 : 0);
  if (text[open] !== '[') return null;
  const bracketEnd = positions.pairs.get(open);
  if (bracketEnd === undefined) return null;
  const end = bracketEnd + 1;
  if (text[end] !== '(') {
    if (!references.size || bracketEnd - open > 1000) return null;
    const label = text.slice(open + 1, end - 1);
    const referenceEnd = text[end] === '[' ? positions.pairs.get(end) : undefined;
    const reference = referenceEnd === undefined ? label : text.slice(end + 1, referenceEnd) || label;
    const href = references.get(normalizeReference(reference));
    return href === undefined ? null : { image, label, href, end: referenceEnd === undefined ? end : referenceEnd + 1 };
  }
  const parenthesisEnd = positions.pairs.get(end);
  if (parenthesisEnd === undefined) return null;
  const label = text.slice(open + 1, end - 1);
  const close = parenthesisEnd + 1;
  const target = text.slice(end + 1, close - 1).trim();
  const href = (target.startsWith('<') ? /^<([^>]*)>/.exec(target)?.[1] : /^(\S+?)(?:\s+["'].*["'])?$/.exec(target)?.[1]) ?? '';
  return { image, label, href: href.replace(/\\([\\()])/g, '$1'), end: close };
}

const isFileTarget = target => target?.attachmentId || target?.relPath || target?.receiptId;
const autoLinkPattern = new RegExp(String.raw`^(?:<(https?://[^\s<>]+)>|(https?://[^\s<>"'${bareUrlCjkDelimiters}]+))`, 'iu');

export function markdownInline(text, depth = 0, allowLinks = true, references = new Map()) {
  if (depth > 24) return text;
  const nodes = [];
  const positions = inlinePositions(text);
  let index = 0, plain = '';
  function flush() { if (plain) { nodes.push(plain); plain = ''; } }
  function push(node) { flush(); nodes.push(React.cloneElement(node, { key: nodes.length })); }
  function reference(chip) {
    if (!references.actions.attachment || !isFileTarget(chip.target)) {
      return <ReferenceChip match={chip} open={references.actions.open}/>;
    }
    references.used.add(chip.target);
    return references.actions.attachment(chip.target);
  }
  while (index < text.length) {
    const rest = text.slice(index);
    if (rest.startsWith('\\\n')) { push(<br />); index += 2; continue; }
    if (text[index] === ' ') {
      let end = index + 1;
      while (text[end] === ' ') end++;
      if (end - index >= 2 && text[end] === '\n') { push(<br />); index = end + 1; }
      else { plain += text.slice(index, end); index = end; }
      continue;
    }
    const escaped = /^\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/.exec(rest);
    if (escaped) { plain += escaped[1]; index += escaped[0].length; continue; }
    const html = index < positions.lastHtmlClose && /^<\/?[a-zA-Z][^>]*>/.exec(rest);
    if (html && !/^<https?:\/\//i.test(rest)) { plain += html[0]; index += html[0].length; continue; }
    const ticks = /^`+/.exec(rest)?.[0];
    if (ticks) {
      const end = nextPosition(positions.ticks.get(ticks.length), index + ticks.length);
      if (end !== -1) {
        const code = text.slice(index + ticks.length, end).replace(/\n/g, ' ');
        const chip = allowLinks && references.actions?.match(code, 0);
        push(chip?.label === code && (isFileTarget(chip.target) || chip.target.projectId)
          ? reference(chip) : <code>{code}</code>);
        index = end + ticks.length; continue;
      }
      plain += ticks; index += ticks.length; continue;
    }
    if (rest.startsWith('![') || (allowLinks && rest.startsWith('['))) {
      const link = readLink(text, index, positions, references);
      if (link) {
        let href = link.href;
        if (!link.image && allowLinks && !/^[a-z]+:/i.test(href)) {
          try { href = decodeURIComponent(href); } catch { /* Keep a literal percent sign. */ }
        }
        const file = !link.image && allowLinks && references.actions?.match(href,0);
        push(isFileTarget(file?.target) && file.label === href ? reference(file) : link.image ? <span className="markdown-image-label">{link.label ? `[图片：${link.label}]` : '[图片]'}</span> : <MarkdownLink href={link.href}>{markdownInline(link.label, depth + 1, false, references)}</MarkdownLink>);
        index = link.end; continue;
      }
    }
    const autoLink = allowLinks && autoLinkPattern.exec(rest);
    if (autoLink) {
      const href = autoLink[1] ?? autoLink[2].replace(/[.,;:!?]+$/, '').replace(/\)+$/, suffix => {
        const url = autoLink[2];
        const extra = Math.max(0, (url.match(/\)/g) ?? []).length - (url.match(/\(/g) ?? []).length);
        return suffix.slice(0, Math.max(0, suffix.length - extra));
      });
      push(<MarkdownLink href={href}>{href}</MarkdownLink>);
      index += autoLink[1] ? autoLink[0].length : href.length; continue;
    }
    const chip = allowLinks && references.actions?.match(text,index);
    if (chip) {
      push(reference(chip));
      index += chip.label.length; continue;
    }
    let matched = false;
    for (const marker of ['***', '___', '**', '__', '~~', '*', '_']) {
      if (!rest.startsWith(marker) || /\s/.test(rest[marker.length] ?? '') || rest.length === marker.length) continue;
      if (marker[0] === '_' && /[\p{L}\p{N}]/u.test(text[index - 1] ?? '')) continue;
      const end = nextPosition(positions.delimiters.get(marker), index + marker.length);
      if (end <= index + marker.length) continue;
      const children = markdownInline(text.slice(index + marker.length, end), depth + 1, allowLinks, references);
      push(marker === '~~' ? <del>{children}</del> : marker.length === 3 ? <strong><em>{children}</em></strong> : marker.length === 2 ? <strong>{children}</strong> : <em>{children}</em>);
      index = end + marker.length; matched = true; break;
    }
    if (matched) continue;
    plain += text[index++];
  }
  flush();
  return nodes;
}

function tableCells(line) {
  let source = line.trim();
  if (source.startsWith('|')) source = source.slice(1);
  if (source.endsWith('|') && !source.endsWith('\\|')) source = source.slice(0, -1);
  const cells = [];
  let cell = '', ticks = 0;
  for (let i = 0; i < source.length; i++) {
    if (source[i] === '\\' && i + 1 < source.length) { cell += source[i] + source[++i]; continue; }
    if (source[i] === '`') {
      let end = i + 1;
      while (source[end] === '`') end++;
      const count = end - i;
      ticks = ticks === count ? 0 : ticks || count;
      cell += source.slice(i, end); i = end - 1; continue;
    }
    if (source[i] === '|' && !ticks) { cells.push(cell.trim()); cell = ''; }
    else cell += source[i];
  }
  cells.push(cell.trim());
  return cells;
}

const listPattern = /^( *)([-+*]|\d{1,9}[.)])\s+(.*)$/;
const fencePattern = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const headingPattern = /^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+\s*)?$/;
const rulePattern = /^ {0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/;
const referencePattern = /^ {0,3}\[([^\]\n]+)\]:\s*(?:<([^<>\n]+)>|(\S+))(?:\s+["'(].*["')])?\s*$/;
function normalizeReference(label) { return label.replace(/\\([\[\]\\])/g, '$1').trim().replace(/\s+/g, ' ').toLowerCase(); }
function collectReferences(lines) {
  const references = new Map();
  let closing = null;
  for (const line of lines) {
    if (closing) { if (closing.test(line)) closing = null; continue; }
    const fence = fencePattern.exec(line);
    if (fence) { closing = new RegExp(`^ {0,3}${fence[1][0]}{${fence[1].length},}\\s*$`); continue; }
    const reference = referencePattern.exec(line);
    if (reference) {
      const key = normalizeReference(reference[1]);
      if (!references.has(key)) references.set(key, reference[2] ?? reference[3]);
    }
  }
  return references;
}
function tableAlignment(line) {
  if (!line?.includes('|')) return null;
  const cells = tableCells(line);
  return cells.length && cells.every(cell => /^:?-{3,}:?$/.test(cell)) ? cells.map(cell => cell.startsWith(':') && cell.endsWith(':') ? 'center' : cell.endsWith(':') ? 'right' : 'left') : null;
}
function startsBlock(lines, index) {
  const line = lines[index] ?? '';
  return !line.trim() || fencePattern.test(line) || headingPattern.test(line) || rulePattern.test(line) || referencePattern.test(line) || /^ {0,3}>/.test(line) || listPattern.test(line) || (line.includes('|') && tableAlignment(lines[index + 1]));
}

export function markdownBlocks(lines, depth = 0, references = collectReferences(lines)) {
  if (depth > 24) return <p>{lines.join('\n')}</p>;
  const nodes = [];
  let index = 0;
  function push(node) { nodes.push(React.cloneElement(node, { key: nodes.length })); }
  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim() || referencePattern.test(line)) { index++; continue; }
    const fence = fencePattern.exec(line);
    if (fence) {
      const content = []; index++;
      const closing = new RegExp(`^ {0,3}${fence[1][0]}{${fence[1].length},}\\s*$`);
      while (index < lines.length && !closing.test(lines[index])) content.push(lines[index++]);
      if (index < lines.length) index++;
      push(<CodeBlock text={content.join('\n')} language={fence[2].trim().split(/\s+/)[0] || '代码'} />); continue;
    }
    const heading = headingPattern.exec(line);
    if (heading) { push(React.createElement(`h${heading[1].length}`, null, markdownInline(heading[2], 0, true, references))); index++; continue; }
    if (rulePattern.test(line)) { push(<hr />); index++; continue; }
    if (/^ {0,3}>/.test(line)) {
      const content = [];
      while (index < lines.length && /^ {0,3}>/.test(lines[index])) content.push(lines[index++].replace(/^ {0,3}> ?/, ''));
      push(<blockquote>{markdownBlocks(content, depth + 1, references)}</blockquote>); continue;
    }
    const alignment = line.includes('|') && tableAlignment(lines[index + 1]);
    if (alignment && tableCells(line).length === alignment.length) {
      const headers = tableCells(line), rows = []; index += 2;
      while (index < lines.length && lines[index].trim() && lines[index].includes('|') && !fencePattern.test(lines[index])) rows.push(tableCells(lines[index++]));
      const labels = headers.map((cell, i) => searchPreviewText(cell) || `第 ${i + 1} 列`);
      push(<div className="markdown-table-scroll" role="region" aria-label="表格" tabIndex={0}><table><thead><tr>{headers.map((cell, i) => <th key={i} style={{ textAlign: alignment[i] }}>{markdownInline(cell, 0, true, references)}</th>)}</tr></thead><tbody>{rows.map((row, r) => <tr key={r}>{headers.map((_, i) => <td key={i} data-label={labels[i]} style={{ textAlign: alignment[i] }}>{markdownInline(row[i] ?? '', 0, true, references)}</td>)}</tr>)}</tbody></table></div>); continue;
    }
    const list = listPattern.exec(line);
    if (list) {
      const indent = list[1].length, ordered = /^\d/.test(list[2]), items = [];
      while (index < lines.length) {
        const item = listPattern.exec(lines[index]);
        if (!item || item[1].length !== indent || /^\d/.test(item[2]) !== ordered) break;
        const bodyIndent = lines[index].length - item[3].length;
        const content = [item[3]]; index++;
        while (index < lines.length) {
          const next = listPattern.exec(lines[index]);
          if (next && next[1].length <= indent) break;
          if (!lines[index].trim()) {
            let nextIndex = index + 1;
            while (nextIndex < lines.length && !lines[nextIndex].trim()) nextIndex++;
            if (nextIndex >= lines.length || /^\S/.test(lines[nextIndex]) && !listPattern.test(lines[nextIndex])) break;
            content.push(''); index = nextIndex; continue;
          }
          const leading = /^ */.exec(lines[index])[0].length;
          if (leading < bodyIndent) break;
          content.push(lines[index++].slice(bodyIndent));
        }
        while (content.length > 1 && !content.at(-1).trim()) content.pop();
        const task = /^\[([ xX])\]\s+(.*)$/.exec(content[0]);
        if (task) content[0] = task[2];
        items.push({ content, task });
        while (index < lines.length && !lines[index].trim()) index++;
      }
      const Tag = ordered ? 'ol' : 'ul';
      push(<Tag start={ordered && parseInt(list[2], 10) !== 1 ? parseInt(list[2], 10) : undefined} className={items.some(item => item.task) ? 'contains-task-list' : undefined}>{items.map(({ content, task }, i) => <li key={i} className={task ? 'task-list-item' : undefined}>{task ? <input type="checkbox" checked={task[1].toLowerCase() === 'x'} disabled aria-label={task[1].toLowerCase() === 'x' ? '已完成' : '未完成'} /> : null}{content.length === 1 ? markdownInline(content[0], 0, true, references) : markdownBlocks(content, depth + 1, references)}</li>)}</Tag>); continue;
    }
    const paragraph = [line]; index++;
    while (index < lines.length && !startsBlock(lines, index)) paragraph.push(lines[index++]);
    push(<p>{markdownInline(paragraph.join('\n'), 0, true, references)}</p>);
  }
  return nodes;
}

export default function Markdown({ text = '', actions }) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const references = collectReferences(lines);
  references.actions = actions;
  if (actions?.attachment) references.used = new Set();
  const blocks = markdownBlocks(lines,0,references);
  const remaining = actions?.remaining?.(references.used);
  if (actions?.separateFiles) {
    // Only detach whole trailing file paragraphs. Inline mentions keep their original position.
    let end = blocks.length;
    while (end > 0) {
      const block = blocks[end - 1], children = block.props.children;
      if (block.type !== 'p' || children.length !== 1 || children[0]?.props?.className !== 'message-file') break;
      end--;
    }
    return <><div className="message-markdown">
      {end > 0 && <div className="bubble">{blocks.slice(0,end)}</div>}
      {blocks.slice(end)}
    </div>{remaining}</>;
  }
  return <><div className="message-markdown">{blocks}</div>{remaining}</>;
}
