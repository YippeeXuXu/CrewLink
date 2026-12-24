// Read only named root streams. Never materialize embedded objects or execute macros.
const signature = Buffer.from('d0cf11e0a1b11ae1','hex')
export const isOle = data => data.subarray(0,8).equals(signature)
const END = 0xfffffffe
const invalid = () => { throw new Error('doc/invalid-document') }

export function oleStreams(data) {
  if (!isOle(data) || data.length < 512 || data.readUInt16LE(28) !== 0xfffe) invalid()
  const shift = data.readUInt16LE(30)
  if (![9,12].includes(shift) || data.readUInt16LE(32) !== 6) invalid()
  const size = 2 ** shift, count = Math.floor(data.length / size) - 1
  const sector = id => {
    if (id >= count) invalid()
    return data.subarray((id + 1) * size, (id + 2) * size)
  }
  const fatCount = data.readUInt32LE(44), fatIds = new Set()
  if (!fatCount || fatCount > count) invalid()
  const addFat = table => {
    for (let p = 0; p + 4 <= table.length && fatIds.size < fatCount; p += 4) {
      const id = table.readUInt32LE(p)
      if (id >= count || fatIds.has(id)) invalid()
      fatIds.add(id)
    }
  }
  addFat(data.subarray(76,512))
  let next = data.readUInt32LE(68)
  for (let n = 0; fatIds.size < fatCount && n < data.readUInt32LE(72); n++) {
    const difat = sector(next)
    addFat(difat.subarray(0,size - 4))
    next = difat.readUInt32LE(size - 4)
  }
  if (fatIds.size !== fatCount) invalid()
  const fat = Buffer.concat(Array.from(fatIds,sector))
  function chain(id, length, table = fat, pool) {
    const width = pool ? 64 : size
    const chunks = [], visited = new Set()
    if (length > data.length) invalid()
    if (length === 0) return Buffer.alloc(0)
    while (id !== END) {
      if (visited.has(id) || id * 4 + 4 > table.length || (pool && (id + 1) * width > pool.length)) invalid()
      visited.add(id)
      chunks.push(pool ? pool.subarray(id * width,(id + 1) * width) : sector(id))
      if (chunks.length * width >= length) break
      id = table.readUInt32LE(id * 4)
    }
    if (length > chunks.length * width) invalid()
    return Buffer.concat(chunks,length)
  }
  const directory = chain(data.readUInt32LE(48))
  const entry = i => {
    if ((i + 1) * 128 > directory.length) invalid()
    const record = directory.subarray(i * 128,(i + 1) * 128)
    const len = record.readUInt16LE(64)
    if (len < 2 || len > 64 || len % 2) invalid()
    return { name:record.toString('utf16le',0,len - 2), type:record[66],
      left:record.readUInt32LE(68), right:record.readUInt32LE(72), child:record.readUInt32LE(76),
      start:record.readUInt32LE(116), length:record.readUInt32LE(120) }
  }
  const root = entry(0), streams = new Map(), seen = new Set(), todo = [root.child]
  if (root.type !== 5) invalid()
  while (todo.length) {
    const id = todo.pop()
    if (id === 0xffffffff) continue
    if (seen.has(id)) invalid()
    seen.add(id)
    const node = entry(id)
    todo.push(node.left,node.right)
    if (node.type === 2) streams.set(node.name.toLowerCase(),node)
  }
  let miniFat, miniStream
  return name => {
    const node = streams.get(name.toLowerCase())
    if (!node) return
    if (node.length >= 4096) return chain(node.start,node.length)
    miniFat ??= chain(data.readUInt32LE(60),data.readUInt32LE(64) * size)
    miniStream ??= chain(root.start,root.length)
    return chain(node.start,node.length,miniFat,miniStream)
  }
}

const cleanText = text => text.replace(/[\r\v\f]/g,'\n').replace(/\x07/g,'\t')
  .replace(/\x13[^\x14\x15]*\x14/g,'').replace(/[\x00-\x08\x0e-\x1f]/g,'').trim()

// Word 97+ stores logical text in CLX piece order, which can differ from file order.
export function wordText(doc, stream) {
  if (doc.readUInt16LE(0) !== 0xa5ec) return ''
  const flags = doc.readUInt16LE(10)
  if (flags & 0x100) throw new Error('doc/encrypted-document')
  const table = stream(flags & 0x200 ? '1Table' : '0Table')
  const characters = doc.readUInt32LE(76)
  if (table && doc.length >= 426 && doc.readUInt32LE(422)) {
    let p = doc.readUInt32LE(418)
    const end = p + doc.readUInt32LE(422)
    if (end > table.length) invalid()
    while (p < end && table[p] === 1) p += 3 + table.readUInt16LE(p + 1)
    if (table[p] !== 2) invalid()
    const length = table.readUInt32LE(p + 1), n = (length - 4) / 12
    p += 5
    if (p + length > end || !Number.isInteger(n) || n < 0) invalid()
    const pieces = [], ansi = new TextDecoder('windows-1252')
    for (let i = 0; i < n; i++) {
      const cp = table.readUInt32LE(p + i * 4)
      if (cp >= characters) break
      const chars = Math.min(characters,table.readUInt32LE(p + i * 4 + 4)) - cp
      const fc = table.readUInt32LE(p + (n + 1) * 4 + i * 8 + 2)
      const compressed = Boolean(fc & 0x40000000)
      const start = compressed ? (fc & 0x3fffffff) / 2 : fc
      const stop = start + chars * (compressed ? 1 : 2)
      if (chars < 0 || stop > doc.length || cp + chars > doc.length) invalid()
      pieces.push(compressed ? ansi.decode(doc.subarray(start,stop)) : doc.toString('utf16le',start,stop))
    }
    return cleanText(pieces.join(''))
  }
  // A simple, non-complex document may have a single contiguous text range.
  const start = doc.readUInt32LE(24), end = doc.readUInt32LE(28)
  if (flags & 4 || start < 32 || end > doc.length || end <= start) return ''
  const bytes = doc.subarray(start,end)
  return cleanText(flags & 0x1000 || bytes.length === characters * 2
    ? bytes.toString('utf16le') : new TextDecoder('gb18030').decode(bytes))
}

export function powerpointText(data) {
  const lines = []
  const visit = (start,stop,depth,notes = false) => {
    if (depth > 64) invalid()
    for (let p = start; p + 8 <= stop;) {
      const type = data.readUInt16LE(p + 2), length = data.readUInt32LE(p + 4)
      const body = p + 8, end = body + length
      if (end > stop) break
      if ((data[p] & 15) === 15) {
        if (type !== 1016) visit(body,end,depth + 1,notes || type === 1008) // skip master placeholders
      }
      // TextCharsAtom and TextBytesAtom (low bytes of Unicode), excluding metadata strings.
      else if (type === 4000 || type === 4008) {
        const line = cleanText(data.toString(type === 4000 ? 'utf16le' : 'latin1',body,end))
        if (line && !(notes && line === '*')) lines.push(line)
      }
      p = end
    }
  }
  visit(0,data.length,0)
  return lines.join('\n')
}
