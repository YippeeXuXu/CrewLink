import test from 'node:test'
import assert from 'node:assert/strict'
import zlib from 'node:zlib'
import { readZip, writeZip, crc32, ZIP_LIMITS } from '../packages/office/zip.js'
import { Package } from '../packages/office/package.js'
import { decodePng, encodePng } from '../packages/office/png.js'
import { docxRead, docxEdit } from '../packages/office/docx.js'
import { checkPackage } from '../packages/office/check.js'

const MiB = 1024 * 1024
const bombData = Buffer.alloc(9 * MiB)
const bomb = writeZip([{ name: 'bomb', data: bombData }])
const errorCode = code => error => error.code === code
const forgedSize = (zip, size) => {
  const copy = Buffer.from(zip)
  const directory = copy.readUInt32LE(copy.length - 6)
  copy.writeUInt32LE(size, 22)
  copy.writeUInt32LE(size, directory + 24)
  return copy
}

// A stored entry exercises the same actual-byte accounting without zlib.
function storedZip(data, declared = data.length) {
  const name = Buffer.from('stored')
  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50)
  local.writeUInt32LE(crc32(data), 14)
  local.writeUInt32LE(data.length, 18)
  local.writeUInt32LE(declared, 22)
  local.writeUInt16LE(name.length, 26)
  const directory = Buffer.alloc(46)
  directory.writeUInt32LE(0x02014b50)
  directory.writeUInt32LE(crc32(data), 16)
  directory.writeUInt32LE(data.length, 20)
  directory.writeUInt32LE(declared, 24)
  directory.writeUInt16LE(name.length, 28)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(1, 8)
  end.writeUInt16LE(1, 10)
  end.writeUInt32LE(directory.length + name.length, 12)
  end.writeUInt32LE(local.length + name.length + data.length, 16)
  return Buffer.concat([local, name, data, directory, name, end])
}

function pngChunk(type, data) {
  const header = Buffer.alloc(8)
  header.writeUInt32BE(data.length)
  header.write(type, 4)
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type), data])))
  return Buffer.concat([header, data, crc])
}
function png({ width = 1, height = 1, colorType = 6, bitDepth = 8, raw = Buffer.alloc(5), idat } = {}) {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(height, 4)
  header[8] = bitDepth
  header[9] = colorType
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk('IHDR', header),
    pngChunk('IDAT', idat ?? zlib.deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0)),
  ])
}

test('ZIP defaults are finite hard budgets', () => {
  assert.deepEqual(ZIP_LIMITS, {
    maxEntries: 2000, maxEntryBytes: 20 * MiB, maxTotalBytes: 64 * MiB,
    maxCompressionRatio: 100, ratioCheckMinBytes: 10 * MiB,
  })
  for (const options of [{ maxTotalBytes: Infinity }, { maxEntryBytes: NaN }, { maxEntries: -1 }, { maxCompressionRatio: 0 }]) {
    assert.throws(() => readZip(bomb, options), TypeError)
  }
})

test('real 9 MiB ZIP bomb hits total budget inside bounded inflation', { timeout: 2000 }, () => {
  assert.ok(bomb.length < 10 * 1024, `fixture compressed to ${bomb.length} bytes`)
  for (const archive of [bomb, forgedSize(bomb, 1), forgedSize(bomb, 0xffffffff)]) {
    for (const open of [readZip, Package.open]) {
      assert.throws(() => open(archive, { maxTotalBytes: MiB }), error => {
        assert.equal(error.code, 'office/zip-total-too-large')
        assert.equal(error.cause?.code, 'ERR_BUFFER_TOO_LARGE')
        return true
      })
    }
  }
})

test('real ZIP bomb hits entry and compression-ratio budgets independently', () => {
  for (const open of [readZip, Package.open]) {
    assert.throws(() => open(forgedSize(bomb, 1), { maxEntryBytes: MiB }), errorCode('office/zip-entry-too-large'))
    assert.throws(() => open(forgedSize(bomb, 1), {
      maxCompressionRatio: 100, ratioCheckMinBytes: 1024,
    }), errorCode('office/zip-ratio-exceeded'))
  }
})

test('default Package.open rejects ratio and entry bombs without caller options', () => {
  const ratioBomb = writeZip([{ name: 'bomb', data: Buffer.alloc(11 * MiB) }])
  assert.throws(() => Package.open(ratioBomb), errorCode('office/zip-ratio-exceeded'))
  // A raised ratio threshold isolates the default 20 MiB entry cap.
  const entryBomb = writeZip([{ name: 'bomb', data: Buffer.alloc(21 * MiB) }])
  assert.throws(() => Package.open(entryBomb, { ratioCheckMinBytes: 22 * MiB }), errorCode('office/zip-entry-too-large'))
})

test('entry counts cannot bypass the cap or the central directory extent', () => {
  const archive = writeZip(Array.from({ length: 2001 }, (_, i) => ({ name: String(i), data: '' })))
  assert.throws(() => readZip(archive), errorCode('office/zip-too-many-entries'))
  assert.throws(() => Package.open(archive), errorCode('office/zip-too-many-entries'))
  const hidden = writeZip([{ name: 'a', data: 'a' }, { name: 'b', data: 'b' }])
  hidden.writeUInt16LE(1, hidden.length - 14)
  hidden.writeUInt16LE(1, hidden.length - 12)
  assert.throws(() => readZip(hidden), /entry count/)
})

test('cumulative budget uses actual output and remaining bytes for each entry', () => {
  const archive = writeZip([{ name: 'a', data: Buffer.alloc(600_000) }, { name: 'b', data: Buffer.alloc(600_000) }])
  assert.throws(() => readZip(archive, { maxTotalBytes: 1_000_000 }), error => {
    assert.equal(error.code, 'office/zip-total-too-large')
    assert.equal(error.cause?.code, 'ERR_BUFFER_TOO_LARGE')
    return true
  })
  assert.equal(readZip(archive, { maxTotalBytes: 1_200_000 }).length, 2)
})

test('stored ZIP entries use real lengths even when headers lie', () => {
  assert.deepEqual(readZip(storedZip(Buffer.from('ok')))[0].data, Buffer.from('ok'))
  assert.throws(() => readZip(storedZip(Buffer.alloc(1024), 1), { maxEntryBytes: 100 }), errorCode('office/zip-entry-too-large'))
  assert.throws(() => readZip(storedZip(Buffer.alloc(1024), 1), { maxTotalBytes: 100 }), errorCode('office/zip-total-too-large'))
})

test('ZIP empty, exact boundary and tiny compressed XML round trips', () => {
  assert.deepEqual(readZip(writeZip([]), { maxEntries: 0, maxTotalBytes: 0 }), [])
  assert.equal(readZip(writeZip([{ name: 'empty', data: '' }]), { maxTotalBytes: 0 })[0].data.length, 0)
  assert.throws(() => readZip(writeZip([{ name: 'one', data: 'x' }]), { maxTotalBytes: 0 }), errorCode('office/zip-total-too-large'))
  const archive = writeZip([{ name: 'a.xml', data: 'x'.repeat(2000) }, { name: 'b.xml', data: 'hello' }])
  assert.deepEqual(readZip(archive, { maxTotalBytes: 2005 }).map(m => m.data.toString()), ['x'.repeat(2000), 'hello'])
  assert.throws(() => readZip(forgedSize(archive, 1)), /declared size/)
})

test('1×1 PNG with a real 2 MiB IDAT bomb is stopped inside zlib', { timeout: 2000 }, () => {
  const malicious = png({ raw: Buffer.alloc(2 * MiB) })
  assert.ok(malicious.length < 3 * 1024)
  assert.throws(() => decodePng(malicious), error => {
    assert.equal(error.code, 'office/png-idat-exceeded')
    assert.equal(error.cause?.code, 'ERR_BUFFER_TOO_LARGE')
    return true
  })
})

test('PNG dimensions are rejected immediately from IHDR', () => {
  for (const [width, height] of [[4097, 1], [1, 4097], [4097, 4097], [0xffffffff, 1], [0, 1], [1, 0]]) {
    assert.throws(() => decodePng(png({ width, height, idat: Buffer.from('invalid') })), errorCode('office/png-dimensions-exceeded'))
  }
})

test('PNG IDAT length must match exact scanline size for each supported channel count', () => {
  for (const [colorType, channels] of [[0, 1], [2, 3], [4, 2], [6, 4]]) {
    const expected = 2 * (1 + 3 * channels)
    const raw = Buffer.alloc(expected)
    assert.equal(decodePng(png({ width: 3, height: 2, colorType, raw })).data.length, 24)
    assert.throws(() => decodePng(png({ width: 3, height: 2, colorType, raw: raw.subarray(1) })), errorCode('office/png-idat-invalid'))
    assert.throws(() => decodePng(png({ width: 3, height: 2, colorType, raw: Buffer.alloc(expected + 1) })), errorCode('office/png-idat-exceeded'))
  }
  assert.throws(() => decodePng(png({ idat: Buffer.from('bad') })), errorCode('office/png-idat-invalid'))
  assert.throws(() => decodePng(png({ raw: Buffer.from([5, 0, 0, 0, 0]) })), errorCode('office/png-idat-invalid'))
})

test('normal PNG round trip preserves exact RGBA pixels and the 4096 edge', () => {
  const image = { width: 2, height: 2, channels: 4, data: Buffer.from([1, 2, 3, 255, 4, 5, 6, 128, 255, 254, 253, 0, 20, 30, 40, 50]) }
  assert.deepEqual(decodePng(encodePng(image)), image)
  assert.equal(decodePng(encodePng({ width: 4096, height: 1, data: Buffer.alloc(4096 * 4) })).width, 4096)
})

test('small DOCX reads, edits and saves with default Package protection', () => {
  const types = '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'
  const document = '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Hello</w:t></w:r></w:p></w:body></w:document>'
  const rels = '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'
  const archive = writeZip([{ name: '[Content_Types].xml', data: types }, { name: '_rels/.rels', data: rels }, { name: 'word/document.xml', data: document }])
  const pkg = Package.open(archive)
  assert.equal(docxRead(pkg).blocks[0].text, 'Hello')
  assert.deepEqual(checkPackage(pkg), [])
  docxEdit(pkg, [{ replace: { find: 'Hello', with: 'CrewLink' } }])
  const saved = Package.open(pkg.save())
  assert.equal(docxRead(saved).blocks[0].text, 'CrewLink')
  assert.deepEqual(checkPackage(saved), [])
})
