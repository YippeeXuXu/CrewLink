// Keep generic headings (e.g. 决定：、负责人：) in the utterance.
export function splitSpeaker(text) {
  const numbered = text.match(/^(?:\[(?:speaker|参会人|说话人)\s*([1-9]\d{0,3})\]\s*[:：]?|(?:speaker|参会人|说话人)\s*([1-9]\d{0,3})\s*[:：])\s*(?=\S)/iu);
  if (numbered) return { speakerId: 'remote-' + (numbered[1] ?? numbered[2]), text: text.slice(numbered[0].length) };
  const named = text.match(/^(我|[\p{Script=Han}]{1,5}(?:总监|经理|老师|主任|先生|女士|总|工|姐|哥)|[小老][\p{Script=Han}]|[A-Z][a-z]{1,23})\s*[:：]\s*(?=\S)/u);
  if (!named) return { text };
  return { text: text.slice(named[0].length), ...(named[1] === '我' ? { speakerId: 'me' } : { speakerName: named[1] }) };
}

export const defaultSpeaker = source => ({ local: 'me', remote: 'remote', unknown: 'unknown' })[source];
export const localSpeaker = id => id === 'me' || /^local-[1-9]\d{0,3}$/u.test(id);
export const speakerTitle = id => ({ me: '我', remote: '对方', unknown: '未区分' })[id] ??
  (localSpeaker(id) ? '发言人 ' + id.slice(6) : '参会人 ' + id.slice(7));
