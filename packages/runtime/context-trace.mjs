import { estimateTokens, transcriptTokens } from './model-window.mjs';

// Only keep measurements and stable references. The text being measured belongs to the outbound request.
export function contextManifest() {
  const entries = [];
  function add(key, label, body, status, reason, extra) {
    const text = body || '';
    entries.push({key, label, status:status ?? (text ? 'injected' : 'empty'),
      chars:text.length, tokens:estimateTokens(text), ...(reason && {reason}), ...extra});
  }
  function selection(key,label,selected,count,shortened = false) {
    const limited = selected.length < count || shortened;
    const status = !count ? 'empty' : !selected.length ? 'skipped' : limited ? 'truncated' : 'injected';
    const stats = selected.reduce((sum,text) => {
      sum.chars += text.length;
      sum.tokens += estimateTokens(text);
      return sum;
    }, {chars:0,tokens:0});
    add(key,label,'',status,limited && '模型窗口不足，部分内容未放入本轮请求',
      {...stats, count:selected.length, availableCount:count, budgetLimited:limited});
  }
  function files(attachments, limit, original, fallback) {
    if (!attachments.length) add('attachments','附件与图片识别');
    for (const [index,file] of attachments.entries()) {
      const key = 'attachment.' + file.id, label = '附件 ' + (index + 1);
      const image = file.kind === 'image';
      if (image && original) {
        add(key,label,'','injected','已发送原图',{input:'image',tokens:1600});
        continue;
      }
      const source = file.text || file.ocrText || '';
      const text = source.slice(0,limit);
      const truncated = source.length > limit || file.extractionStatus === 'truncated';
      const status = !text ? (source || file.extractionStatus !== 'ready' ? 'skipped' : 'empty') : truncated ? 'truncated' : 'injected';
      const reason = [
        image && (fallback ? '原图被模型拒绝，已回退到文字识别' : '仅使用图片识别文字'),
        !source && '仅有附件信息，无可用正文',
        source.length > limit && '正文超出本轮预览额度',
        file.extractionStatus === 'truncated' && '解析结果已截断',
      ].filter(Boolean).join('，');
      add(key,label,text,status,reason,{input:image ? 'ocr' : 'text',ocrFallback:Boolean(image && fallback),extractionStatus:file.extractionStatus,budgetLimited:source.length > limit});
    }
  }
  function finish({model,budget,messages,compacted,items,fixedCount,recentCount}) {
    const reduced = Boolean(budget.retries || compacted || entries.some(item => item.budgetLimited || item.key === 'history.checkpoint'));
    return {items,fixedCount,recentCount,entries,window:{modelId:model.id,contextWindow:model.contextWindow,check:budget.check,hard:budget.hard,
      usable:budget.usable,ai:budget.ai,estimatedTokens:transcriptTokens(messages) + (budget.extra ?? 0),
      reduced,overflowRetries:budget.retries,toolHistoryCompacted:compacted},
      ...(reduced && {windowLimited:true})};
  }
  return {add,selection,files,finish};
}
