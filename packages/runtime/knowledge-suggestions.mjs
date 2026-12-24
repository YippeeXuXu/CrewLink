import { messageExcerpt } from './knowledge-history.mjs';

const DAY = 86_400_000;
const RULES = [
  { id: 'conclusion-first', title: '结论先行', text: '回复先给结论，再展开依据和细节。', pattern: /先(说|给|写|讲|列出)?结论|结论(放)?(在|到)?最?前(面)?|\b(?:lead|start)\s+with\s+the\s+conclusion\b/iu },
  { id: 'margin-column', title: '表格保留毛利列', text: '制作经营或报价表时，保留毛利列。', pattern: /表格[^。！？\n]{0,32}(?:加|带|列|保留|要有|包含|补上|放)[^。！？\n]{0,12}毛利|毛利(?:额|率)?(?:列|这一列)/u },
  { id: 'plain-language', title: '措辞客观克制', text: '职场文案使用客观、克制的措辞，少用夸张形容词。', pattern: /(?:少用|避免|别用|不要用|删掉)[^。！？\n]{0,10}夸张(?:的)?(?:词|形容词|表述|措辞)|\bavoid exaggerated (?:language|adjectives)\b/iu },
];
const durable = /请记住|以后|今后|长期|每次|一律|\b(?:always|from now on|remember to)\b/iu;
const request = /请|应该|务必|必须|需要|补上|改成|改为|必带|去掉|不要|\b(?:please|should|need|must)\b/iu;
const retraction = /不用|无需|不必|取消|别再|刚才说错|撤回|改回|(?:不要|不需要|避免|别)\s*先(?:给|说|写|讲)?结论|\b(?:no longer|stop|don't)\b/iu;

export function reviewCorrections(messages, { ownerPrincipalId, now }) {
  const since = now - 30 * DAY;
  const recent = messages.filter(message => message.authorPrincipalId === ownerPrincipalId && message.role === 'user'
    && Number.isFinite(message.createdAt) && message.createdAt >= since && message.createdAt <= now)
    .sort((left, right) => right.createdAt - left.createdAt || right.seq - left.seq);
  return RULES.flatMap(rule => {
    const sources = [];
    let explicit = false;
    for (const message of recent) {
      const text = String(message.text ?? '').trim();
      if (text.startsWith('>') || text.startsWith('```') || text.length > 1200 || !rule.pattern.test(text)) continue;
      // A later correction withdrawing this preference takes precedence over older evidence.
      if (retraction.test(text)) break;
      if (!durable.test(text) && !request.test(text) && !/^(?:先(?:说|给|写|讲)?结论|少用夸张(?:的)?形容词)[。！？!]?$/.test(text)) continue;
      explicit ||= durable.test(text);
      sources.push({ ...messageExcerpt(message, rule.title), text: text.slice(0, 320) + (text.length > 320 ? '…' : ''), roomId: message.roomId });
    }
    const distinctDays = new Set(sources.map(source => Math.floor(source.createdAt / DAY))).size;
    if (!explicit && distinctDays < 2) return [];
    return [{ id: rule.id, title: rule.title, text: rule.text, sources: sources.slice(0, 3), createdAt: sources[0].createdAt }];
  }).sort((left, right) => right.createdAt - left.createdAt);
}
