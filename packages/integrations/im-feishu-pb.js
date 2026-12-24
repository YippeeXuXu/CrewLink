// The pbbp2 wire envelope only. uint64 fields are always decoded as bigint.
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })
const MAX_UINT64 = (1n << 64n) - 1n

function integer(value, signed = false) {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) throw new RangeError('Unsafe protobuf integer')
  const n = BigInt(value)
  if (signed ? n < -2147483648n || n > 2147483647n : n < 0n || n > MAX_UINT64) throw new RangeError('Protobuf integer out of range')
  return n < 0n ? BigInt.asUintN(64, n) : n
}

function varint(out, value) {
  do {
    const byte = Number(value & 127n)
    value >>= 7n
    out.push(byte | (value ? 128 : 0))
  } while (value)
}

function bytesField(out, field, bytes) {
  varint(out, BigInt(field * 8 + 2))
  varint(out, BigInt(bytes.length))
  for (const byte of bytes) out.push(byte)
}

export function encodeFrame(frame) {
  const out = []
  for (const [field, key] of [[1, 'SeqID'], [2, 'LogID'], [3, 'service'], [4, 'method']]) {
    if (frame[key] == null) continue
    varint(out, BigInt(field * 8))
    varint(out, integer(frame[key], field >= 3))
  }
  for (const header of frame.headers ?? []) {
    const nested = []
    bytesField(nested, 1, encoder.encode(header.key ?? ''))
    bytesField(nested, 2, encoder.encode(header.value ?? ''))
    bytesField(out, 5, nested)
  }
  for (const [field, key] of [[6, 'payload_encoding'], [7, 'payload_type'], [8, 'payload'], [9, 'LogIDNew']]) {
    if (frame[key] == null) continue
    const bytes = field === 8 ? frame[key] : encoder.encode(frame[key])
    if (!(bytes instanceof Uint8Array)) throw new TypeError('Protobuf payload must be Uint8Array')
    bytesField(out, field, bytes)
  }
  return Uint8Array.from(out)
}

class Reader {
  constructor(bytes) {
    this.bytes = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes
    if (!(this.bytes instanceof Uint8Array)) throw new TypeError('Expected protobuf bytes')
    this.pos = 0
  }
  varint() {
    let n = 0n
    for (let i = 0; i < 10; i++) {
      if (this.pos >= this.bytes.length) throw new Error('Truncated protobuf varint')
      const b = this.bytes[this.pos++]
      if (i === 9 && b > 1) throw new Error('Protobuf varint overflow')
      n |= BigInt(b & 127) << BigInt(i * 7)
      if (!(b & 128)) return n
    }
    throw new Error('Invalid protobuf varint')
  }
  take(size) {
    if (size > BigInt(this.bytes.length - this.pos)) throw new Error('Truncated protobuf field')
    const start = this.pos
    this.pos += Number(size)
    return this.bytes.subarray(start, this.pos)
  }
  tag() {
    const tag = this.varint()
    const field = Number(tag >> 3n), wire = Number(tag & 7n)
    if (!field || field > 0x1fffffff) throw new Error('Invalid protobuf field number')
    return { field, wire }
  }
  skip(wire, field, depth = 0) {
    if (wire === 0) this.varint()
    else if (wire === 1) this.take(8n)
    else if (wire === 2) this.take(this.varint())
    else if (wire === 5) this.take(4n)
    else if (wire === 3 && depth < 32) {
      while (this.pos < this.bytes.length) {
        const tag = this.tag()
        if (tag.wire === 4) {
          if (tag.field !== field) throw new Error('Mismatched protobuf group')
          return
        }
        this.skip(tag.wire, tag.field, depth + 1)
      }
      throw new Error('Truncated protobuf group')
    } else throw new Error('Invalid protobuf wire type')
  }
}

function decode(bytes, header = false) {
  const r = new Reader(bytes)
  const out = header ? { key: '', value: '' } : {
    SeqID: 0n, LogID: 0n, service: 0, method: 0, headers: [],
    payload_encoding: '', payload_type: '', payload: new Uint8Array(), LogIDNew: '',
  }
  while (r.pos < r.bytes.length) {
    const { field, wire } = r.tag()
    if (header && field <= 2 && wire === 2) out[field === 1 ? 'key' : 'value'] = decoder.decode(r.take(r.varint()))
    else if (!header && field <= 4 && wire === 0) {
      const n = r.varint()
      out[['', 'SeqID', 'LogID', 'service', 'method'][field]] = field < 3 ? n : Number(BigInt.asIntN(32, n))
    } else if (!header && field >= 5 && field <= 9 && wire === 2) {
      const value = r.take(r.varint())
      if (field === 5) out.headers.push(decode(value, true))
      else out[{ 6: 'payload_encoding', 7: 'payload_type', 8: 'payload', 9: 'LogIDNew' }[field]] = field === 8 ? value.slice() : decoder.decode(value)
    } else r.skip(wire, field)
  }
  return out
}

export const decodeFrame = bytes => decode(bytes)
export const headerOf = (frame, key) => frame.headers?.find(header => header.key === key)?.value
