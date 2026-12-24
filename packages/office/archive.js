// Only called in DocWorkerHost. No NODEFS mounts, shell, host paths or password prompt.
// 7z-wasm includes an unRAR decoder. Its code may not be used to develop a RAR archiver.
import SevenZip from '7z-wasm'
import { validateRelativeDeliverablePath } from '../core/contracts/file-gateway.mjs'
import { readZip, ZIP_LIMITS } from './zip.js'

const fail = code => { throw new Error('doc/' + code) }
const damaged = () => fail('archive-damaged')
const unsafe = () => fail('archive-unsafe')
const encrypted = () => fail('archive-encrypted')
const tooLarge = () => fail('archive-limit')

function checkedName(name) {
  try { return validateRelativeDeliverablePath(name) }
  catch { unsafe() }
}

// 7-Zip technical listing uses one field per line and a blank separator.
// Check all names and budgets before decoding. Only the checked paths may receive bytes.
async function unpack(data, format, options) {
  const signature = format === '7z' ? '377abcaf271c' : '526172211a07'
  if (data.toString('hex',0,6) !== signature) damaged()
  const entries = new Map()
  let current = Object.create(null), total = 0, reason
  function list(line) {
    if (/^Enter password/i.test(line)) { reason='archive-encrypted'; return }
    if (!line) {
      if (!Object.hasOwn(current,'Path')) return
      if (current.Encrypted === '+') encrypted()
      const directory = current.Folder === '+' || /^D/.test(current.Attributes)
      const name = checkedName(current.Path)
      if (entries.has(name) || current['Symbolic Link'] || current['Hard Link'] || current['Copy Link'] ||
          current['Alternate Stream'] === '+' || /(?:^| )l[rwx-]{9}/.test(current.Attributes)) unsafe()
      if (!/^\d+$/.test(current.Size)) damaged()
      const size = Number(current.Size)
      total += size
      if (entries.size >= options.maxEntries || size > options.maxEntryBytes || total > options.maxTotalBytes ||
          (total >= ZIP_LIMITS.ratioCheckMinBytes && total > data.length * ZIP_LIMITS.maxCompressionRatio)) tooLarge()
      if (directory && size) damaged()
      entries.set(name,{name:directory ? name + '/' : name, size, directory})
      current = Object.create(null)
      return
    }
    const field = line.indexOf(' = ')
    if (field < 1 || Object.hasOwn(current,line.slice(0,field))) damaged()
    current[line.slice(0,field)] = line.slice(field+3)
  }
  const engine = await SevenZip({ stdin:() => null, print:list, printErr:line=>{
    if (/password|encrypt/i.test(line)) reason='archive-encrypted'
  } })
  const fs = engine.FS, source = '/source.' + format
  fs.writeFile(source,data)
  const run = args => {
    try {
      if (engine.callMain([...args,'-bd','-y','-sccUTF-8',source]) !== 0) damaged()
    } catch (error) {
      // Emscripten may rethrow a numeric exception after an encrypted header.
      if (reason) fail(reason)
      throw error
    }
    if (reason) fail(reason)
  }
  run(['l','-ba','-slt'])
  list('')
  const write = fs.write
  let expanded = 0
  fs.symlink = unsafe
  fs.write = (stream, bytes, offset, length, position, ...rest) => {
    if (stream.fd > 2) {
      const entry = stream.path.startsWith('/out/') && entries.get(stream.path.slice(5))
      if (!entry || entry.directory) unsafe()
      expanded += length
      if ((position ?? stream.position) + length > entry.size || expanded > total) tooLarge()
    }
    return write(stream,bytes,offset,length,position,...rest)
  }
  run(['x','-o/out','-bso0'])
  for (const entry of entries.values()) {
    options.onEntry(entry.size)
    if (entry.directory) continue
    const path = '/out/' + entry.name
    const stat = fs.lstat(path)
    if (!fs.isFile(stat.mode) || stat.size !== entry.size) damaged()
    entry.data = Buffer.from(fs.readFile(path).buffer)
    fs.unlink(path)
  }
  return [...entries.values()]
}

export async function archiveMembers(data, format, options) {
  try {
    if (format === 'zip') return readZip(data,options)
    if (format === '7z' || format === 'rar') return await unpack(data,format,options)
    damaged()
  } catch (error) {
    if (error.code === 'file/unsafe-path' || error.code === 'office/duplicate-entry') unsafe()
    if (/^office\/zip-/.test(error.code) || /^doc\/archive-/.test(error.message)) throw error
    if (/encrypted zip/.test(error.message)) encrypted()
    damaged()
  }
}
