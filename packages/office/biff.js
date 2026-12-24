import { indexedColors, cellMark, colorName } from './marks.js'
import { MAX_ZIP_TOTAL_BYTES } from '../core/contracts/doc-parser.mjs'

const invalid = () => { throw new Error('doc/invalid-document') }
const u16 = (b, p = 0) => b.readUInt16LE(p)
const u32 = (b, p = 0) => b.readUInt32LE(p)
function* records(data, offset) {
  for (let p = offset; p + 4 <= data.length;) {
    const id = u16(data,p), end = p + 4 + u16(data,p + 2)
    if (end > data.length) invalid()
    if (id === 0x0a) return
    if (id === 0x2f) throw new Error('doc/encrypted-document')
    yield [id,data.subarray(p + 4,end)]
    p = end
  }
}

// The CONTINUE leading option byte only exists inside the character array.
// Rich text runs and phonetic data can cross record boundaries without that byte.
function strings(parts, count, start) {
  let part = 0, pos = start
  const next = () => { if (!parts[++part]?.length) invalid(); pos = 0 }
  const byte = () => {
    if (pos === parts[part].length) next()
    return parts[part][pos++]
  }
  const word = () => byte() + byte() * 256
  const out = []
  for (let i = 0; i < count; i++) {
    let left = word()
    const flags = byte(), runs = flags & 8 ? word() : 0
    let skip = 4 * runs + (flags & 4 ? word() + 65536 * word() : 0)
    let wide = flags & 1, text = ''
    while (left) {
      if (pos === parts[part].length) { next(); wide = byte() & 1 }
      const chunk = parts[part], width = wide + 1
      const n = Math.min(left,Math.floor((chunk.length - pos) / width))
      if (!n) invalid()
      text += chunk.toString(wide ? 'utf16le' : 'latin1',pos,pos + width * n)
      pos += width * n
      left -= n
    }
    while (skip) {
      if (pos === parts[part].length) next()
      const n = Math.min(skip,parts[part].length - pos)
      pos += n
      skip -= n
    }
    out.push(text)
  }
  return out
}

function rk(b, pos) {
  const raw = b.readInt32LE(pos)
  let value
  if (raw & 2) value = raw >> 2
  else {
    const bytes = Buffer.alloc(8)
    bytes.writeInt32LE(raw & ~3,4)
    value = bytes.readDoubleLE()
  }
  return raw & 1 ? value / 100 : value
}

function address(row, column) {
  let letters = ''
  for (let i = column + 1; i; i = Math.floor((i - 1) / 26)) letters = String.fromCharCode(65 + (i - 1) % 26) + letters
  return letters + (row + 1)
}

export function biffText(data) {
  if (u16(data) !== 0x809) invalid()
  const unicode = u16(data,4) >= 0x600
  const sheets = [], fonts = [], styles = [], palette = [...indexedColors], parts = []
  let continuing = false, codepage = 936
  for (const [id,b] of records(data,0)) {
    if (id === 0x3c && continuing) { parts.push(b); continue }
    continuing = id === 0xfc
    if (continuing) parts.push(b)
    else if (id === 0x42) codepage = u16(b)
    else if (id === 0x85 && b[5] === 0) sheets.push(b)
    else if (id === 0x31) {
      if (fonts.length === 4) fonts.push(null) // font index four is reserved
      fonts.push({ index:u16(b,4), bold:u16(b,6) >= 700, strike:Boolean(u16(b,2) & 8) })
    } else if (id === 0x92) {
      for (let i = 0; i < Math.min(u16(b),56); i++) palette[i + 8] = b.toString('hex',2 + 4*i,5 + 4*i)
    } else if (id === 0xe0) styles.push(b)
  }
  const shared = parts.length ? strings(parts,u32(parts[0],4),8) : []
  const marks = styles.map(xf => {
    const font = fonts[u16(xf)]
    const fillIndex = xf.length >= 20 && (xf[17] >> 2) ? xf[18] & 127 : undefined
    return cellMark({ ...font, font:colorName(palette[font?.index]), fill:colorName(palette[fillIndex],true) })
  })
  const decoder = new TextDecoder(({ 950:'big5', 932:'shift_jis', 1252:'windows-1252', 65001:'utf-8' })[codepage] ?? 'gb18030')
  const lines = []
  let size = 0
  const push = text => {
    size += text.length + 1
    if (size > MAX_ZIP_TOTAL_BYTES / 2) throw new Error('doc/output-limit')
    lines.push(text)
  }
  for (const sheet of sheets) {
    const name = unicode ? sheet.toString(sheet[7] & 1 ? 'utf16le' : 'latin1',8,8 + sheet[6] * (1 + (sheet[7] & 1)))
      : decoder.decode(sheet.subarray(7,7 + sheet[6]))
    push('工作表 ' + name)
    let lastRow, pending
    function cell(b, value, offset = 4) {
      const row = u16(b), col = u16(b,2) + (offset - 4) / 6
      const mark = marks[u16(b,offset)] ?? ''
      if (value === '' && !mark) return
      push((row === lastRow ? '\t' : '\n') + address(row,col) + ':' + value + mark)
      lastRow = row
    }
    for (const [id,b] of records(data,u32(sheet))) {
      switch (id) {
        case 0xfd: cell(b,shared[u32(b,6)] ?? ''); break // LABELSST
        case 0x204: case 0xd6:
          cell(b,unicode ? strings([b],1,6)[0] : decoder.decode(b.subarray(8,8 + u16(b,6))))
          break
        case 0x203: cell(b,b.readDoubleLE(6)); break
        case 0x27e: cell(b,rk(b,6)); break
        case 0xbd:
          for (let p = 4; p + 6 <= b.length - 2; p += 6) cell(b,rk(b,p + 2),p)
          break
        case 0x205: cell(b,b[7] ? '#错误' : Boolean(b[6])); break
        case 0x201: cell(b,''); break
        case 0x06: // FORMULA cached value or following STRING
          if (u16(b,12) !== 0xffff) cell(b,b.readDoubleLE(6))
          else if (b[6] === 0) pending = b
          else cell(b,b[6] === 1 ? Boolean(b[8]) : b[6] === 2 ? '#错误' : '')
          break
        case 0x207:
          if (pending) cell(pending,unicode ? strings([b],1,0)[0] : decoder.decode(b.subarray(2)))
          pending = undefined
          break
      }
    }
    push('\n')
  }
  if (!sheets.length) invalid()
  return lines.join('').trim()
}
