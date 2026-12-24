import { extname } from 'node:path'
import { spawnSync } from 'node:child_process'
import { MAX_PPTX_ENTRIES, MAX_ZIP_ENTRIES, MAX_ZIP_TOTAL_BYTES, MAX_ZIP_ENTRY_BYTES } from '../core/contracts/doc-parser.mjs'
import { parseKind, displayCell, archiveExtension, textExtension } from '../shared/document-formats.js'
import { decodeText } from '../shared/text-decoding.js'
import { Package } from './package.js'
import { readZip } from './zip.js'
import { archiveMembers } from './archive.js'
import { elementsOf } from './xml.js'
import { docxRead } from './docx.js'
import { xlsxWorkbook } from './xlsx.js'
import { pptxInventory } from './pptx.js'
import { biffText } from './biff.js'
import { isOle, oleStreams, powerpointText, wordText } from './ole.js'
import { mailText } from './mail.js'
import { markupText, ofdText, rtfText } from './text-formats.js'

// Count actual expanded bytes and entries across the archive AND inline Office summaries.
function zipOptions(budget) {
  return {
    readOnly:true, maxTotalBytes:budget.bytes, maxEntries:budget.entries, maxEntryBytes:MAX_ZIP_ENTRY_BYTES,
    onEntry(bytes) { budget.bytes -= bytes; budget.entries-- },
  }
}

function readOffice(data, format, budget) {
  const pkg = Package.open(data,zipOptions(budget))
  if (format === 'wps' || format === 'et' || format === 'xls' || format === 'doc' || format === 'ppt') {
    if (pkg.has('xl/workbook.xml')) format = 'xlsx'
    else if (pkg.has('word/document.xml')) format = 'docx'
    else if (pkg.has('ppt/presentation.xml')) format = 'pptx'
  }
  if (format === 'docx') return docxRead(pkg,{ changes:true })
  if (format === 'xlsx') return xlsxWorkbook(pkg)
  if (format !== 'pptx') throw new Error('doc/invalid-document')
  const inventory = pptxInventory(pkg)
  return { ...inventory, slides:inventory.slides.map(slide => ({
    ...slide, texts:elementsOf(pkg.xml(slide.part).documentElement,'a:t').map(node => node.textContent),
  })) }
}

function* officeLines(result,limit) {
  for (const sheet of result.sheets ?? []) {
    yield '工作表 ' + sheet.name
    if (sheet.merges?.length) yield '合并 ' + sheet.merges.join('、')
    for (const row of sheet.rows) {
      let line = ''
      for (const ref of Object.keys(row.cells)) {
        line += (line ? '\t' : '') + ref + ':' + displayCell(row.cells[ref])
        if (line.length > limit) break
      }
      yield line
    }
  }
  for (const name of result.definedNames ?? []) yield name.name + '=' + name.value
  for (const block of result.blocks ?? []) {
    if (block.type === 'table') for (const row of block.rows) yield row.map(cell => cell.text).join('\t')
    else yield block.text
  }
  for (const section of result.sections ?? []) yield section.text
  for (const note of result.comments ?? []) if (!note.anchorsTo) yield '[批注:' + note.text + ']'
  for (const [index,slide] of (result.slides ?? []).entries()) {
    yield '第 ' + (index + 1) + ' 页'
    yield* slide.texts
    if (slide.notes) yield '备注 ' + slide.notes
  }
}

function compact(result, limit) {
  let text = ''
  for (const line of officeLines(result,limit)) {
    if (text) text += '\n'
    text += line.slice(0,limit + 1 - text.length)
    if (text.length > limit) return { text:text.slice(0,limit).replace(/[\uD800-\uDBFF]$/,''), truncated:true }
  }
  return { text }
}

function legacyText(data, format, nested) {
  if (isOle(data)) {
    const stream = oleStreams(data)
    const workbook = stream('Workbook') ?? stream('Book')
    if (workbook) return biffText(workbook)
    const word = stream('WordDocument'), slides = word ? null : stream('PowerPoint Document')
    if (word || slides) {
      try {
        const text = word ? wordText(word,stream) : powerpointText(slides)
        if (text) return text
      } catch (error) {
        if (error.message === 'doc/encrypted-document') throw error
      }
      if (process.platform === 'darwin' && !nested) {
        const result = spawnSync('/usr/bin/textutil',['-convert','txt','-encoding','UTF-8','-stdin','-stdout'],
          { input:data, timeout:4000, killSignal:'SIGKILL', maxBuffer:MAX_ZIP_ENTRY_BYTES, encoding:'utf8' })
        if (result.status === 0 && result.stdout.trim() && !result.stdout.includes('\0')) return result.stdout.trim()
      }
    }
    throw new Error('doc/no-text')
  }
  if (format === 'rtf' || /^\s*\{\\rtf/.test(data.toString('latin1',0,32))) return rtfText(data)
  if (data.length > 4 && data.readUInt16LE(0) === 0x809) return biffText(data)
  return markupText(data)
}

const textFile = /\.(txt|md|markdown|csv|tsv|jsonl?|log|xml|html?|ya?ml|ini|js|ts|py|sql|css)$/i
async function archiveText(members,budget) {
  const lines = ['压缩包目录（' + members.length + ' 项）']
  for (const member of members) lines.push(member.name + (member.name.endsWith('/') ? '' : '  ' + member.size + ' 字节'))
  let remaining = 32
  for (const member of members) {
    const kind = parseKind(extname(member.name).toLowerCase())
    if (!member.size || member.size > 2 * 1024 * 1024 || archiveExtension.test(extname(member.name)) ||
        (!kind && !textFile.test(member.name))) continue
    if (remaining-- === 0) { lines.push('其余文件仅列目录'); break }
    let text
    try {
      if (!kind) text = decodeText(member.data)
      else if (kind === 'parse-pdf') {
        const { pdfExtractText } = await import('./pdf-read.js')
        text = (await pdfExtractText(member.data,{ maxOutputChars:2001 })).text
      } else text = (await readDocument(kind,member.data,{ budget,compactLimit:2001,nested:true })).text
    } catch (error) {
      if (/^office\/zip-/.test(error.code)) throw error
      text = '暂不可提取'
    }
    if (text) lines.push('\n【' + member.name + '】\n' + text.slice(0,2000) + (text.length > 2000 ? '…' : ''))
  }
  return lines.join('\n')
}

export async function readDocument(kind, data, {
  budget = { bytes:MAX_ZIP_TOTAL_BYTES, entries:kind === 'parse-pptx' ? MAX_PPTX_ENTRIES : MAX_ZIP_ENTRIES }, compactLimit, nested = false, archiveEntry, page,
} = {}) {
  const format = kind.slice(6)
  if (archiveExtension.test('.'+format)) {
    if (nested) throw new Error('doc/archive-binary')
    const members = await archiveMembers(data,format,zipOptions(budget))
    if (archiveEntry === undefined) return { text:await archiveText(members,budget) }
    const member = members.find(item => item.name === archiveEntry && !item.name.endsWith('/'))
    if (!member) throw new Error('doc/archive-missing')
    const extension = extname(member.name).toLowerCase()
    if (textExtension.test(extension)) return { text:decodeText(member.data) }
    if (extension === '.pdf') {
      const { pdfExtractText } = await import('./pdf-read.js')
      return pdfExtractText(member.data,page)
    }
    const inner = parseKind(extension)
    if (!inner || archiveExtension.test(extension)) throw new Error('doc/archive-binary')
    return readDocument(inner,member.data,{budget,nested:true})
  }
  if (format === 'ofd') return { text:ofdText(readZip(data,zipOptions(budget))) }
  if (format === 'eml') return { text:mailText(data) }
  const modern = ['docx','xlsx','pptx'].includes(format)
  if (modern || (data.length >= 4 && data.readUInt32LE(0) === 0x04034b50)) {
    const result = readOffice(data,format,budget)
    if (compactLimit !== undefined || !modern) return compact(result,compactLimit ?? MAX_ZIP_TOTAL_BYTES / 2)
    return result
  }
  const text = legacyText(data,format,nested)
  if (!text) throw new Error('doc/no-text')
  return { text }
}
