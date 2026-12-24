import { CrewLinkError } from '../core/contracts/actor.mjs';

const fail = code => { throw new CrewLinkError('file/' + code); };
const preview = text => text.length <= 96 ? text : text.slice(0,93).toWellFormed() + '…';

export function editText(bytes, {edits, ...one}) {
  const utf16 = bytes[0] === 255 && bytes[1] === 254 ? 'utf-16le' :
    bytes[0] === 254 && bytes[1] === 255 ? 'utf-16be' : null;
  const bom = utf16 ? 2 : bytes[0] === 239 && bytes[1] === 187 && bytes[2] === 191 ? 3 : 0;
  let body;
  try { body = new TextDecoder(utf16 ?? 'utf-8',{fatal:true}).decode(bytes); }
  catch { fail('edit-encoding'); }
  if (/[\x00-\x08\x0e-\x1f\x7f]/u.test(body)) fail('edit-encoding');
  if (edits === undefined) edits = [one];
  else if (Object.keys(one).length || !Array.isArray(edits) || !edits.length || edits.length > 100) fail('invalid-edit');
  const eol = body.match(/\r\n?|\n/)?.[0] ?? '\n';
  const starts = [0];
  for (const match of body.matchAll(/\r\n?|\n/g)) starts.push(match.index + match[0].length);
  const changes = edits.map(({oldText,newText,startLine,endLine}) => {
    if (typeof newText !== 'string' || newText.includes('\0') || !newText.isWellFormed()) fail('invalid-edit');
    let start, end;
    if (oldText !== undefined) {
      if (typeof oldText !== 'string' || !oldText || startLine !== undefined || endLine !== undefined) fail('invalid-edit');
      start = body.indexOf(oldText);
      if (start < 0) fail('edit-not-found');
      if (body.indexOf(oldText,start+1) >= 0) fail('edit-ambiguous');
      end = start + oldText.length;
    } else {
      if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine)) fail('invalid-edit');
      const lines = starts.length - Number(starts.length > 1 && starts.at(-1) === body.length);
      if (startLine < 1 || startLine > endLine || endLine > lines) fail('edit-line-range');
      start = starts[startLine-1];
      end = starts[endLine] ?? body.length;
      const delimiter = body.slice(Math.max(start,end-2),end).match(/(?:\r\n?|\n)$/)?.[0] ?? '';
      newText = newText.replace(/\r\n?|\n/g,eol);
      if (newText && delimiter && !/[\n\r]$/.test(newText)) newText += delimiter;
    }
    return {start,end,newText};
  }).sort((a,b)=>a.start-b.start);
  const parts = [], diff = [];
  let cursor = 0, line = 1;
  for (const {start,end,newText} of changes) {
    if (start < cursor) fail('edit-overlap');
    while (starts[line] <= start) line++;
    if (diff.length < 10) diff.push({line, before:preview(body.slice(start,end)), after:preview(newText)});
    parts.push(body.slice(cursor,start),newText);
    cursor = end;
  }
  parts.push(body.slice(cursor));
  const result = Buffer.from(parts.join(''),utf16 ? 'utf16le' : 'utf8');
  if (utf16 === 'utf-16be') result.swap16();
  return {bytes:bom ? Buffer.concat([bytes.subarray(0,bom),result]) : result, changes:changes.length,diff};
}
