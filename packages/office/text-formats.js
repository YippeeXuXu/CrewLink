import { decodeText } from '../shared/text-decoding.js'
import { decode, elementsOf, parseXml } from './xml.js'

export function htmlText(source) {
  return decode(source.replace(/<!--[\s\S]*?-->|<(script|style|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,'')
    .replace(/[\r\n\t ]+/g,' ').replace(/<\/(?:td|th)\s*>/gi,'\t')
    .replace(/<br\b[^>]*>|<\/(?:p|div|tr|h[1-6]|li|table)\s*>/gi,'\n')
    .replace(/<[^>]+>/g,'').replace(/&nbsp;/gi,' ').replace(/[ \t]+\n/g,'\n')
    .replace(/\n +/g,'\n').replace(/\n{3,}/g,'\n\n')).trim()
}

const tag = node => node.tagName.split(':').pop()
const named = (root,name) => elementsOf(root).filter(node => tag(node) === name)
export function markupText(data) {
  const source = decodeText(data)
  if (/<(?:\w+:)?Workbook\b/i.test(source) && /<(?:\w+:)?Worksheet\b/i.test(source) && !/<html\b/i.test(source)) {
    const root = parseXml(source).documentElement
    return named(root,'Worksheet').map(sheet => {
      const name = sheet.getAttribute('ss:Name') ?? sheet.getAttribute('Name') ?? ''
      const rows = named(sheet,'Row').map(row => row.children.filter(c => tag(c) === 'Cell')
        .map(c => named(c,'Data')[0]?.textContent ?? '').join('\t'))
      return ['工作表 ' + name,...rows].join('\n')
    }).join('\n\n')
  }
  if (/<(?:!doctype|html|head|body|table|tr|div|p|xml|\?xml)\b/i.test(source)) return htmlText(source)
  return source.trim()
}

export function ofdText(members) {
  const parts = members.filter(m => /(?:^|\/)(?:Content|OFD|Document)\.xml$/i.test(m.name))
    .sort((a,b) => a.name.localeCompare(b.name,'en',{ numeric:true }))
  const lines = []
  for (const part of parts) {
    const root = parseXml(decodeText(part.data)).documentElement
    const page = /(?:^|\/)Content\.xml$/i.test(part.name)
    for (const node of elementsOf(root)) {
      const name = tag(node)
      if (name === 'TextCode' || (!page && ['Title','Author','Subject','Abstract','Keywords','CustomData'].includes(name))) {
        const text = node.textContent.trim()
        if (text) lines.push(text)
      }
    }
  }
  if (!lines.length) throw new Error('doc/no-text')
  return lines.join('\n')
}

const ignored = new Set(['fonttbl','colortbl','stylesheet','info','pict','object','objdata','datastore','themedata',
  'filetbl','listtable','listoverridetable','generator','fldinst','xmlnstbl','nonshppict','shppict','rsidtbl'])
const symbols = { par:'\n', line:'\n', tab:'\t', cell:'\t', row:'\n', page:'\n', emdash:'—', endash:'–',
  bullet:'•', lquote:'‘', rquote:'’', ldblquote:'“', rdblquote:'”', '~':' ', '_':'-', '{':'{', '}':'}', '\\':'\\' }
const encodings = { 936:'gb18030', 950:'big5', 932:'shift_jis', 949:'euc-kr', 65001:'utf-8' }

// RTF control words are ASCII. Keep adjacent raw and escaped bytes together for DBCS.
export function rtfText(data) {
  const raw = data.toString('latin1').trimStart()
  if (!raw.startsWith('{\\rtf')) throw new Error('doc/invalid-document')
  const stack = [], control = /\\(?:'([0-9a-fA-F]{2})|([a-zA-Z]+)(-?\d+)? ?|(.))/y
  let state = { uc:1, skip:false, encoding:'gb18030' }, fallback = 0, bytes = '', text = ''
  const flush = () => {
    if (bytes) {
      text += new TextDecoder(state.encoding).decode(Buffer.from(bytes,'latin1'))
      bytes = ''
    }
  }
  for (let i = 0; i < raw.length;) {
    const c = raw[i]
    if (c === '{' || c === '}') {
      flush()
      fallback = 0
      if (c === '{') { stack.push(state); state = { ...state } }
      else state = stack.pop()
      if (!state || stack.length > 512) throw new Error('doc/invalid-document')
      i++
      continue
    }
    if (c === '\r' || c === '\n') { i++; continue }
    if (c !== '\\') {
      if (fallback) fallback--
      else if (!state.skip) bytes += c
      i++
      continue
    }
    control.lastIndex = i
    const match = control.exec(raw)
    if (!match) { i++; continue }
    i = control.lastIndex
    const [,hex,word,arg,symbol] = match, n = Number(arg)
    if (hex) {
      if (fallback) fallback--
      else if (!state.skip) bytes += String.fromCharCode(parseInt(hex,16))
      continue
    }
    flush()
    if (word === 'bin' && n >= 0) { i += n; continue }
    if (symbol === '*' || ignored.has(word)) state.skip = true
    if (state.skip) continue
    if (word === 'ansicpg') state.encoding = encodings[n] ?? (n >= 1250 && n <= 1258 ? 'windows-' + n : 'gb18030')
    else if (word === 'uc' && n >= 0) state.uc = n
    else if (word === 'u' && Number.isInteger(n)) { text += String.fromCharCode(n & 65535); fallback = state.uc }
    else if (fallback) fallback--
    else if (Object.hasOwn(symbols,word ?? symbol)) text += symbols[word ?? symbol]
  }
  flush()
  return text.trim()
}
