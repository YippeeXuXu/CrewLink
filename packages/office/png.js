// PNG decode/encode (8-bit grey, RGB and RGBA) plus contact sheets.
import zlib from 'node:zlib'

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const crcTable = (() => {
  const table = new Int32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let c = i
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[i] = c
  }
  return table
})()
const crc32 = (buf) => {
  let c = -1
  for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ -1) >>> 0
}

const chunk = (type, data) => {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(data.length, 0)
  head.write(type, 4, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'ascii'), data])), 0)
  return Buffer.concat([head, data, crc])
}

const pngError = (code, message, cause) => Object.assign(new Error(message, { cause }), { code: `office/${code}` })

export function decodePng(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
  if (!buf.subarray(0, 8).equals(SIGNATURE)) throw new Error('not a png file')
  let offset = 8
  let width = 0
  let height = 0
  let colorType = 6
  let bitDepth = 8
  let seenHeader = false
  const idat = []
  let palette = null
  while (offset < buf.length) {
    if (offset + 12 > buf.length) throw pngError('png-idat-invalid', 'truncated PNG chunk')
    const length = buf.readUInt32BE(offset)
    if (offset + 12 + length > buf.length) throw pngError('png-idat-invalid', 'truncated PNG chunk')
    const type = buf.toString('ascii', offset + 4, offset + 8)
    const data = buf.subarray(offset + 8, offset + 8 + length)
    if (!seenHeader && type !== 'IHDR') throw pngError('png-idat-invalid', 'PNG must start with IHDR')
    if (type === 'IHDR') {
      if (seenHeader || length !== 13) throw pngError('png-idat-invalid', 'invalid PNG IHDR')
      seenHeader = true
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      if (width === 0 || height === 0 || width > 4096 || height > 4096 || width * height > 16_777_216) {
        throw pngError('png-dimensions-exceeded', 'PNG dimensions exceed 4096 by 4096 or 16777216 pixels')
      }
      if (data[10] !== 0 || data[11] !== 0) throw pngError('png-idat-invalid', 'unsupported PNG compression or filter method')
      bitDepth = data[8]
      colorType = data[9]
      if (data[12] !== 0) throw new Error('interlaced png files are not supported')
    } else if (type === 'PLTE') palette = Buffer.from(data)
    else if (type === 'IDAT') idat.push(Buffer.from(data))
    else if (type === 'IEND') break
    offset += 12 + length
  }
  if (!seenHeader) throw pngError('png-idat-invalid', 'missing PNG IHDR')
  if (![0, 2, 3, 4, 6].includes(colorType)) throw pngError('png-idat-invalid', 'unsupported PNG color type')
  if (bitDepth !== 8) throw new Error('only 8-bit png files are supported')
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : colorType === 4 ? 2 : 1
  const stride = Math.ceil(width * channels * bitDepth / 8)
  const expectedBytes = height * (1 + stride)
  let raw
  try {
    raw = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: expectedBytes })
  } catch (error) {
    const code = error.code === 'ERR_BUFFER_TOO_LARGE' ? 'png-idat-exceeded' : 'png-idat-invalid'
    throw pngError(code, 'PNG IDAT does not fit its expected scanlines', error)
  }
  if (raw.length !== expectedBytes) throw pngError('png-idat-invalid', 'PNG IDAT length does not match its expected scanlines')
  const out = Buffer.alloc(width * height * 4)
  const previous = Buffer.alloc(stride)
  let position = 0
  for (let y = 0; y < height; y += 1) {
    const filter = raw[position]
    if (filter > 4) throw pngError('png-idat-invalid', 'invalid PNG scanline filter')
    position += 1
    const line = Buffer.from(raw.subarray(position, position + stride))
    position += stride
    for (let i = 0; i < stride; i += 1) {
      const left = i >= channels ? line[i - channels] : 0
      const up = previous[i]
      const upLeft = i >= channels ? previous[i - channels] : 0
      let value = line[i]
      if (filter === 1) value = (value + left) & 0xff
      else if (filter === 2) value = (value + up) & 0xff
      else if (filter === 3) value = (value + ((left + up) >> 1)) & 0xff
      else if (filter === 4) {
        const p = left + up - upLeft
        const pa = Math.abs(p - left), pb = Math.abs(p - up), pc = Math.abs(p - upLeft)
        const predictor = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft
        value = (value + predictor) & 0xff
      }
      line[i] = value
    }
    line.copy(previous)
    for (let x = 0; x < width; x += 1) {
      const src = x * channels
      const dst = (y * width + x) * 4
      if (channels === 4) { out[dst] = line[src]; out[dst + 1] = line[src + 1]; out[dst + 2] = line[src + 2]; out[dst + 3] = line[src + 3] }
      else if (channels === 3) { out[dst] = line[src]; out[dst + 1] = line[src + 1]; out[dst + 2] = line[src + 2]; out[dst + 3] = 255 }
      else if (channels === 2) { out[dst] = out[dst + 1] = out[dst + 2] = line[src]; out[dst + 3] = line[src + 1] }
      else if (palette) { const index = line[src] * 3; out[dst] = palette[index]; out[dst + 1] = palette[index + 1]; out[dst + 2] = palette[index + 2]; out[dst + 3] = 255 }
      else { out[dst] = out[dst + 1] = out[dst + 2] = line[src]; out[dst + 3] = 255 }
    }
  }
  return { width, height, data: out, channels: 4 }
}

export function encodePng(image) {
  const { width, height, data } = image
  const channels = image.channels ?? 4
  const colorType = channels === 3 ? 2 : channels === 4 ? 6 : 0
  const stride = width * channels
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0
    data.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = colorType
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

export function contactSheet(images, { cols = 3, width = 240 } = {}) {
  const columns = Math.max(1, Number(cols))
  const cellWidth = Math.max(1, Number(width))
  const tiles = images.map((image) => {
    const cellHeight = Math.max(1, Math.round(image.height * cellWidth / image.width))
    return { image, cellHeight }
  })
  const rows = Math.ceil(tiles.length / columns) || 1
  const rowHeights = []
  for (let row = 0; row < rows; row += 1) {
    const slice = tiles.slice(row * columns, (row + 1) * columns)
    rowHeights.push(slice.length === 0 ? 0 : Math.max(...slice.map((tile) => tile.cellHeight)))
  }
  const sheetWidth = columns * cellWidth
  // each row carries its tiles twice their height so captions have room
  const sheetHeight = rowHeights.reduce((sum, value) => sum + value * 2, 0)
  const out = Buffer.alloc(sheetWidth * sheetHeight * 4, 255)
  let y = 0
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < columns; col += 1) {
      const tile = tiles[row * columns + col]
      if (!tile) continue
      const scale = cellWidth / tile.image.width
      const targetHeight = Math.round(tile.image.height * scale)
      for (let dy = 0; dy < targetHeight; dy += 1) {
        const sy = Math.min(tile.image.height - 1, Math.floor(dy / scale))
        for (let dx = 0; dx < cellWidth; dx += 1) {
          const sx = Math.min(tile.image.width - 1, Math.floor(dx / scale))
          const src = (sy * tile.image.width + sx) * (tile.image.channels ?? 4)
          const dst = ((y + dy) * sheetWidth + col * cellWidth + dx) * 4
          out[dst] = tile.image.data[src]
          out[dst + 1] = tile.image.data[src + 1]
          out[dst + 2] = tile.image.data[src + 2]
          out[dst + 3] = 255
        }
      }
    }
    y += rowHeights[row] * 2
  }
  return { width: sheetWidth, height: sheetHeight, data: out, channels: 4 }
}
