// Minimal ZIP reader/writer for OOXML packages.
// Reads only what Office parts need: stored and deflated members, raw bytes kept
// so untouched parts survive a save byte for byte.
import zlib from 'node:zlib'
import { MAX_ZIP_ENTRIES, MAX_ZIP_ENTRY_BYTES, MAX_ZIP_TOTAL_BYTES } from '../core/contracts/doc-parser.mjs'
import { validateRelativeDeliverablePath } from '../core/contracts/file-gateway.mjs'

const EOCD = 0x06054b50
const CENTRAL = 0x02014b50
const LOCAL = 0x04034b50

export const crc32 = zlib.crc32

const findEocd = (buf) => {
  const start = Math.max(0, buf.length - 0x10000 - 22)
  for (let i = buf.length - 22; i >= start; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD && i + 22 + buf.readUInt16LE(i + 20) === buf.length) return i
  }
  throw new Error('not a zip file: no end of central directory record')
}

export const ZIP_LIMITS = Object.freeze({
  maxEntries: MAX_ZIP_ENTRIES,
  maxEntryBytes: MAX_ZIP_ENTRY_BYTES,
  maxTotalBytes: MAX_ZIP_TOTAL_BYTES,
  maxCompressionRatio: 100,
  ratioCheckMinBytes: 10 * 1024 * 1024,
})

const zipError = (code, message, cause) => Object.assign(new Error(message, { cause }), { code: `office/${code}` })

const limitsOf = (options) => {
  const limits = { ...ZIP_LIMITS }
  for (const key of Object.keys(limits)) {
    if (options[key] !== undefined) limits[key] = options[key]
    const value = limits[key]
    if (!Number.isFinite(value) || value < 0 || (key !== 'maxCompressionRatio' && !Number.isSafeInteger(value))
      || (key === 'maxCompressionRatio' && value === 0)) {
      throw new TypeError(`${key} must be a finite ${key === 'maxCompressionRatio' ? 'positive number' : 'non-negative integer'}`)
    }
  }
  return limits
}

export function readZip(buffer, options = {}) {
  return readMembers(buffer,options,false)
}

// The original inventory protocol returns metadata only, even for archives without CRCs.
// All consumers of member contents go through readZip and verify the checksum.
export function zipInventory(buffer) {
  try {
    const entries = readMembers(buffer,{},true)
    return { entries, totalBytes:entries.reduce((total, entry) => total + entry.bytes,0) }
  } catch (error) {
    if (error.code === 'file/unsafe-path' || error.code === 'office/duplicate-entry') throw error
    throw new Error(error.code?.startsWith('office/zip-') ? 'doc/zip-limit' : 'doc/invalid-zip')
  }
}

function readMembers(buffer,options,inventory) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
  const limits = limitsOf(options)
  const eocd = findEocd(buf)
  const count = buf.readUInt16LE(eocd + 10)
  const cdSize = buf.readUInt32LE(eocd + 12)
  const cdOffset = buf.readUInt32LE(eocd + 16)
  if (count > limits.maxEntries) throw zipError('zip-too-many-entries', `ZIP has more than ${limits.maxEntries} entries`)
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error('zip64 archives are not supported')
  }
  if (buf.readUInt16LE(eocd + 4) !== 0 || buf.readUInt16LE(eocd + 6) !== 0
    || buf.readUInt16LE(eocd + 8) !== count) throw new Error('multi-disk zip archives are not supported')
  const cdEnd = cdOffset + cdSize
  if (cdEnd !== eocd) throw new Error('broken central directory')
  const members = [], names = new Set()
  const utf8 = new TextDecoder('utf-8', { fatal: true })
  let totalBytes = 0
  let p = cdOffset
  for (let i = 0; i < count; i += 1) {
    if (p + 46 > cdEnd || buf.readUInt32LE(p) !== CENTRAL) throw new Error('broken central directory')
    const flags = buf.readUInt16LE(p + 8)
    const method = buf.readUInt16LE(p + 10)
    const crc = buf.readUInt32LE(p + 16)
    const csize = buf.readUInt32LE(p + 20)
    const usize = buf.readUInt32LE(p + 24)
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    const localOff = buf.readUInt32LE(p + 42)
    if (p + 46 + nameLen + extraLen + commentLen > cdEnd) throw new Error('broken central directory')
    if (!nameLen || buf.readUInt16LE(p + 34) !== 0) throw new Error('invalid zip directory entry')
    const nameBytes = buf.subarray(p + 46, p + 46 + nameLen)
    let name
    try { name = utf8.decode(nameBytes) }
    catch (error) {
      if (flags & 0x800) throw error
      name = new TextDecoder('gb18030', { fatal: true }).decode(nameBytes)
    }
    validateRelativeDeliverablePath(name.endsWith('/') ? name.slice(0,-1) : name)
    if (inventory && (usize > limits.maxEntryBytes || usize + totalBytes > limits.maxTotalBytes))
      throw zipError('zip-limit','ZIP inventory exceeds declared budget')
    if (names.has(name)) throw zipError('duplicate-entry', 'duplicate ZIP entry')
    names.add(name)
    if (flags & 1) throw new Error('encrypted zip members are not supported')
    if (localOff + 30 > cdOffset || buf.readUInt32LE(localOff) !== LOCAL) throw new Error('broken local header')
    const lName = buf.readUInt16LE(localOff + 26)
    const lExtra = buf.readUInt16LE(localOff + 28)
    const dataStart = localOff + 30 + lName + lExtra
    if (buf.readUInt16LE(localOff + 8) !== method || buf.readUInt16LE(localOff + 6) !== flags
      || !nameBytes.equals(buf.subarray(localOff + 30, localOff + 30 + lName))) throw new Error('inconsistent local header')
    if (dataStart + csize > cdOffset) throw new Error('truncated zip member')
    const raw = buf.subarray(dataStart, dataStart + csize)
    const remainingBudget = limits.maxTotalBytes - totalBytes
    // Sizes declared in either header never determine an allocation or an output limit.
    // Below the ratio threshold, small highly compressible XML remains acceptable.
    const ratioBudget = Math.max(limits.ratioCheckMinBytes - 1, Math.floor(csize * limits.maxCompressionRatio))
    let outputLimit = limits.maxEntryBytes
    let limitCode = 'zip-entry-too-large'
    if (remainingBudget < outputLimit) { outputLimit = remainingBudget; limitCode = 'zip-total-too-large' }
    if (ratioBudget < outputLimit) { outputLimit = ratioBudget; limitCode = 'zip-ratio-exceeded' }
    const overLimit = cause => zipError(limitCode, `ZIP entry ${name} exceeds ${limitCode} budget (${outputLimit} bytes)`, cause)
    let bytes
    if (method === 0) {
      if (raw.length > outputLimit) throw overLimit()
      bytes = inventory || options.readOnly ? raw : Buffer.from(raw)
    } else if (method === 8) {
      try {
        // zlib requires a positive limit; the zero-budget case is checked immediately below.
        bytes = zlib.inflateRawSync(raw, { maxOutputLength: Math.max(1, outputLimit) })
      } catch (error) {
        if (error.code === 'ERR_BUFFER_TOO_LARGE') throw overLimit(error)
        throw error
      }
    } else {
      throw new Error(`unsupported zip compression method ${method}`)
    }
    if (bytes.length > outputLimit) throw overLimit()
    totalBytes += bytes.length
    options.onEntry?.(bytes.length)
    if (bytes.length !== usize) throw new Error('a zip member does not match its declared size')
    if (inventory) members.push({ name, bytes:bytes.length })
    else {
      if (crc32(bytes) !== crc) throw new Error('a zip member does not match its checksum')
      members.push({ name, method, crc, size: bytes.length, compressedSize: csize,
        data: bytes, ...(method === 8 && !options.readOnly ? { raw: Buffer.from(raw) } : {}) })
    }
    p += 46 + nameLen + extraLen + commentLen
  }
  if (p !== cdEnd) throw new Error('central directory entry count does not match its size')
  return members
}

const blankRecord = (width, pairs) => {
  const buf = Buffer.alloc(width)
  for (const [at, kind, value] of pairs) {
    if (kind === 2) buf.writeUInt16LE(value, at)
    else buf.writeUInt32LE(value, at)
  }
  return buf
}

export function writeZip(members) {
  const localChunks = []
  const directory = []
  let cursor = 0
  for (const source of members) {
    const nameBytes = Buffer.from(source.name, 'utf8')
    const payload = source.data === undefined ? null : Buffer.from(source.data)
    const compressed = payload === null ? source.raw : zlib.deflateRawSync(payload)
    const checksum = payload === null ? (source.crc ?? 0) : crc32(payload)
    const plainSize = payload === null ? (source.size ?? 0) : payload.length
    const deflatedSize = compressed.length
    localChunks.push(
      blankRecord(30, [[0, 4, LOCAL], [4, 2, 20], [6, 2, 0x0800], [8, 2, 8], [14, 4, checksum], [18, 4, deflatedSize], [22, 4, plainSize], [26, 2, nameBytes.length]]),
      nameBytes,
      compressed,
    )
    directory.push(
      blankRecord(46, [[0, 4, CENTRAL], [4, 2, 20], [6, 2, 20], [8, 2, 0x0800], [10, 2, 8], [16, 4, checksum], [20, 4, deflatedSize], [24, 4, plainSize], [28, 2, nameBytes.length], [42, 4, cursor]]),
      nameBytes,
    )
    cursor += 30 + nameBytes.length + deflatedSize
  }
  const table = Buffer.concat(directory)
  const end = blankRecord(22, [[0, 4, EOCD], [8, 2, members.length], [10, 2, members.length], [12, 4, table.length], [16, 4, cursor]])
  return Buffer.concat([...localChunks, table, end])
}
