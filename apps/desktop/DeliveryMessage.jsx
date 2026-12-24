import { useEffect, useRef, useState } from 'react';
import { invoke } from './api.js';
import { copyText } from './clipboard.js';
import { Icon } from './ui.jsx';
import { DELIVERY_TAGS } from '../../packages/shared/delivery-reference.js';
import { toolOutcome } from '../../packages/shared/tool-status.js';

const tags = new Set(DELIVERY_TAGS);
function renderedMarkup(root) {
  const output = [];
  function add(node) {
    if (node.nodeType === 3) { if (node.nodeValue) output.push({ tag: 'text', value: node.nodeValue }); return; }
    if (node.nodeType !== 1 || node.matches('button:not(.message-reference),.markdown-code-header')) return;
    if (node.matches('input[type=checkbox]')) {
      output.push({ tag: 'text', value: node.checked ? '☑ ' : '☐ ' });
      return;
    }
    const tag = node.localName;
    if (tags.has(tag)) {
      const href = tag === 'a' && node.getAttribute('href');
      output.push(href ? { tag, value: href } : { tag });
    }
    for (const child of node.childNodes) add(child);
    if (tags.has(tag) && tag !== 'br' && tag !== 'hr') output.push({ tag, close: true });
  }
  add(root);
  return output;
}

export async function copyPlainMessage(message, article, root) {
  const files = message.attachments?.map(item => item.name).filter(Boolean).join('、');
  const text = [message.text, root?.innerText, files, article?.querySelector('.bubble')?.innerText]
    .find(value => value?.trim());
  if (!text) throw new Error('clipboard/empty');
  await copyText(text);
}

export function useDeliveryActions(message, article, notify) {
  const working = useRef(false);
  const [feedback, setFeedback] = useState(null);
  useEffect(() => { if (feedback) { const timeout = setTimeout(() => setFeedback(null), 1200); return () => clearTimeout(timeout); } }, [feedback]);
  async function run(action, format) {
    if (working.current) return;
    working.current = true;
    try {
      const root = article.current?.querySelector('.bubble > .message-text > .message-markdown');
      if (action === 'selection') await copyText(format);
      else if (action === 'copy' && format === 'plain') await copyPlainMessage(message, article.current, root);
      else if (!root) throw new Error('delivery/empty-message');
      else {
        const result = await invoke(`delivery:${action}`, { roomId: message.roomId, messageId: message.messageId, format, markup: renderedMarkup(root) });
        if (result.cancelled) return;
      }
      if (action === 'export') notify?.('文件已保存');
      else if (action === 'selection') notify?.('已复制');
      else setFeedback({ text: '已复制' });
    } catch (error) {
      const text = /invalid-save-extension/.test(String(error?.message)) ? '请保留所选格式的文件扩展名' : action === 'export' ? '未能保存文件，请重试' : '复制未完成，请重试';
      if (notify) notify(text); else setFeedback({ text });
    } finally { working.current = false; }
  }
  return { run, feedback: feedback?.text };
}

const formMarker = /\[crewlink-form:([a-zA-Z0-9_.:-]{1,256})\|([^|\[\]\r\n]{1,80})\]/g;
export function messageActions(message) {
  const cards = new Map();
  let text = (message.text ?? '').replace(formMarker, (_, id, name) => {
    cards.set('form:' + id, { kind:'form', id, name, title:'业务填报', label:'去填报', icon:'apps' });
    return '';
  });
  if (message.role === 'assistant' && message.authorPrincipalId?.startsWith('local:')) {
    const deliveries = new Set();
    for (const step of message.process ?? []) {
      if (!['succeeded','partial'].includes(toolOutcome(step))) continue;
      const details = step.result?.details;
      if (step.toolName === 'create_deliverable' && details?.relPath) deliveries.add(details.relPath);
      if (step.toolName === 'business_draft' && details?.draftId && details.name) {
        cards.set('draft:' + details.draftId, { kind:'draft', id:details.draftId, name:details.name, title:'业务应用草案', label:'预览并发布', icon:'apps' });
      }
    }
    // The engine appends these exact paragraphs for deliveries omitted from
    // the reply. Keep the stored message and its version bindings intact.
    if (deliveries.size) {
      const paragraphs = text.split('\n\n');
      while (paragraphs.length > 1) {
        const path = /^交付文件：`(deliverables\/[^\r\n`]+)`$/.exec(paragraphs.at(-1))?.[1];
        if (!deliveries.has(path)) break;
        paragraphs.pop();
      }
      text = paragraphs.join('\n\n');
    }
  }
  return { text:text.trim() ? text : '', cards:[...cards.values()] };
}

export function ActionCards({cards, onAction, notify}) {
  async function open(card) {
    try { await onAction(card); }
    catch { notify?.('该应用已不可用，请刷新后重试。'); }
  }
  return cards.map(card => <div className="chat-action-card" key={card.kind + card.id}>
    <span className="chat-action-icon"><Icon name={card.icon} size={20} /></span>
    <div className="chat-action-info">
      <strong title={card.name}>{card.title} · {card.name}</strong>
    </div>
    <div className="row wrap">
      <button type="button" className="secondary-button ui-btn--sm" onClick={() => open(card)}>{card.label}</button>
    </div>
  </div>);
}
