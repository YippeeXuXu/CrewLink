import { fstatSync, readSync } from 'node:fs';
import { CrewLinkError } from '../core/contracts/actor.mjs';

// Runs in the cancellable file worker. A bad expression cannot stall the desktop event loop.
export function fileSearch({query,regex=false,caseSensitive=false,extensions=[],limit=50,offset=0}) {
  if (typeof query !== 'string' || !query.length || query.length > 512 || !Number.isSafeInteger(limit) ||
      limit < 1 || limit > 200 || !Number.isSafeInteger(offset) || offset < 0) throw new CrewLinkError('file/invalid-page');
  const suffixes = extensions.map(ext=>'.'+ext.replace(/^\./,'').toLowerCase());
  const needle = caseSensitive ? query : query.toLowerCase();
  let pattern;
  if (regex) {
    try { pattern = new RegExp(query,caseSensitive ? 'u' : 'iu'); }
    catch { throw new CrewLinkError('file/invalid-regex'); }
  }
  const matches = [], chunk = Buffer.allocUnsafe(64*1024);
  let count = 0, scanned = 0, skipped = 0, truncated = false;
  function scan(fd, path, stat) {
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8*1024*1024) { skipped++; return; }
    const initialCount = count, initialMatches = matches.length;
    const reset = () => { count = initialCount; matches.length = initialMatches; truncated = false; };
    function decode(encoding) {
      let decoder, line = 0, carry = '', pos = 0, previousCR = false;
      function visit(text) {
        line++;
        const index = pattern ? text.search(pattern) : (caseSensitive ? text : text.toLowerCase()).indexOf(needle);
        if (index < 0 || count++ < offset) return;
        if (matches.length === limit) { truncated = true; return; }
        const left = Math.max(0,index-80), right = Math.min(text.length,index+160);
        const snippet = (left ? '…':'') + text.slice(left,right).toWellFormed() + (right < text.length ? '…':'');
        matches.push({path,line,snippet});
      }
      while (pos < stat.size && !truncated) {
        const n = readSync(fd,chunk,0,Math.min(chunk.length,stat.size-pos),pos);
        if (!n) throw new CrewLinkError('file/external-modification-detected');
        if (!decoder) {
          const bom = chunk[0] === 255 && chunk[1] === 254 ? 'utf-16le' : chunk[0] === 254 && chunk[1] === 255 ? 'utf-16be' : null;
          decoder = new TextDecoder(bom ?? encoding,{fatal:true});
        }
        pos += n;
        let text = decoder.decode(chunk.subarray(0,n),{stream:pos < stat.size});
        if (/[\x00-\x08\x0e-\x1f\x7f]/u.test(text)) throw new CrewLinkError('file/binary');
        if (previousCR && text.startsWith('\n')) text = text.slice(1);
        previousCR = text.endsWith('\r');
        let start = 0;
        // Scan each chunk once even when a minified file occupies a single line.
        for (const delimiter of text.matchAll(/\r\n?|\n/g)) {
          visit(carry + text.slice(start,delimiter.index));
          if (truncated) return;
          carry = '';
          start = delimiter.index + delimiter[0].length;
        }
        carry += text.slice(start);
      }
      if (carry) visit(carry);
    }
    try {
      try { decode('utf-8'); }
      catch (error) {
        if (error.code !== 'ERR_ENCODING_INVALID_ENCODED_DATA') throw error;
        reset();
        decode('gb18030');
      }
      const after = fstatSync(fd);
      if (stat.size !== after.size || stat.mtimeMs !== after.mtimeMs) throw new CrewLinkError('file/external-modification-detected');
      scanned++;
    } catch { reset(); skipped++; }
  }
  return {
    accepts:name=>!suffixes.length || suffixes.some(suffix=>name.toLowerCase().endsWith(suffix)),
    scan, skip(){ skipped++; }, get done(){ return truncated; },
    result:()=>({matches,scanned,skipped,truncated,nextOffset:truncated ? offset+matches.length : null}),
  };
}
