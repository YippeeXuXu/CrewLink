import { decodeText } from '../shared/text-decoding.js'
import { htmlText } from './text-formats.js'

function decoded(bytes, charset) {
  if (charset && !/^us-ascii$/i.test(charset)) {
    try { return new TextDecoder(/^gb(?:k|2312)$/i.test(charset) ? 'gb18030' : charset).decode(bytes) }
    catch { /* Invalid labels also occur on otherwise valid UTF-8 mail. */ }
  }
  try { return decodeText(bytes) } catch { return bytes.toString('utf8') }
}

function transfer(source, type) {
  if (/^(?:b|base64)$/i.test(type)) return Buffer.from(source,'base64')
  if (/^(?:q|quoted-printable)$/i.test(type)) {
    source = source.replace(/=\r?\n/g,'').replace(/=([\da-f]{2})/gi,(_,b) => String.fromCharCode(parseInt(b,16)))
  }
  return Buffer.from(source,'latin1')
}

function headerText(raw) {
  const text = decoded(Buffer.from(raw,'latin1'))
  return text.replace(/(\?=)[ \t]+(?==\?)/g,'$1').replace(/=\?([^?\s]+)\?([bq])\?([^?]*)\?=/gi,
    (_,charset,mode,encoded) => decoded(transfer(/^q$/i.test(mode) ? encoded.replaceAll('_',' ') : encoded,mode),charset))
}

function parameters(line) {
  const params = new Map()
  for (const [,key,quoted,token] of line.matchAll(/;\s*([\w*-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;\s]*))/g)) {
    params.set(key.toLowerCase(),quoted?.replace(/\\(.)/g,'$1') ?? token)
  }
  return params
}

function filename(params,key) {
  let value = params.get(key + '*') ?? ''
  for (let i = 0; params.has(key + '*' + i + '*'); i++) value += params.get(key + '*' + i + '*')
  if (!value) return headerText(params.get(key) ?? '')
  const [,charset,encoded] = /^([^']*)'[^']*'(.*)$/.exec(value) ?? [null,'utf-8',value]
  return decoded(Buffer.from(encoded.replace(/%([\da-f]{2})/gi,(_,b) => String.fromCharCode(parseInt(b,16))),'latin1'),charset)
}

function* splitParts(body, boundary) {
  const marker = '--' + boundary
  let start
  for (let i = 0; i < body.length;) {
    const lf = body.indexOf('\n',i), next = lf < 0 ? body.length : lf + 1
    if (body.startsWith(marker,i)) {
      const suffix = body.slice(i + marker.length,next).trim()
      if (suffix === '' || suffix === '--') {
        if (start !== undefined) yield body.slice(start,i).replace(/\r?\n$/,'')
        if (suffix) return
        start = next
      }
    }
    i = next
  }
  if (start !== undefined) yield body.slice(start)
}

export function mailText(data) {
  const lines = [], files = []
  let count = 0
  function part(raw,depth) {
    if (depth > 32 || ++count > 2000) throw new Error('doc/input-limit')
    const separator = /\r?\n\r?\n/.exec(raw)
    if (!separator || separator.index > 256 * 1024) throw new Error('doc/invalid-document')
    const headers = new Map()
    for (const line of raw.slice(0,separator.index).replace(/\r?\n[ \t]+/g,' ').split(/\r?\n/)) {
      const colon = line.indexOf(':')
      if (colon > 0) headers.set(line.slice(0,colon).toLowerCase(),line.slice(colon + 1).trim())
    }
    if (!depth) {
      for (const [key,label] of Object.entries({ from:'发件人', to:'收件人', cc:'抄送', date:'日期', subject:'主题' })) {
        if (headers.has(key)) lines.push(label + '：' + headerText(headers.get(key)))
      }
    }
    const type = headers.get('content-type') ?? 'text/plain'
    const mime = type.split(';')[0].trim().toLowerCase()
    const params = parameters(type), disposition = headers.get('content-disposition') ?? ''
    const name = filename(parameters(disposition),'filename') || filename(params,'name')
    if (name || /^attachment\b/i.test(disposition)) {
      files.push(name || '未命名附件')
      return ''
    }
    const body = raw.slice(separator.index + separator[0].length)
    if (mime.startsWith('multipart/')) {
      const boundary = params.get('boundary')
      if (!boundary) throw new Error('doc/invalid-document')
      const variants = []
      for (const child of splitParts(body,boundary)) {
        const text = part(child,depth + 1)
        if (text) variants.push(text)
      }
      return mime === 'multipart/alternative' ? variants[0] ?? '' : variants.join('\n')
    }
    if (mime !== 'text/plain' && mime !== 'text/html') return ''
    const text = decoded(transfer(body,headers.get('content-transfer-encoding')),params.get('charset'))
    return mime === 'text/html' ? htmlText(text) : text.trim()
  }
  const body = part(data.toString('latin1'),0)
  if (files.length) lines.push('附件：' + files.join('、'))
  if (body) lines.push('',body)
  return lines.join('\n')
}
