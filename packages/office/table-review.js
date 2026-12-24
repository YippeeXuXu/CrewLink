import { Package } from './package.js'
import { xlsxWorkbook } from './xlsx.js'
import { recalculateCells } from './xlsx-calculate.js'
import { decodeText } from '../shared/text-decoding.js'
import { displayCell } from '../shared/document-formats.js'
import { columnName, columnNumber } from '../shared/table-position.js'

// Iterate logical records. A quoted newline is part of the field, not a new row.
function* records(text, separator) {
  let row = [], field = '', quoted = false, start = 0
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (char === '"') {
      if (quoted && text[i + 1] === '"') { field += '"'; i++ }
      else if (quoted || !field) quoted = !quoted
      else field += char
    } else if (!quoted && (char === separator || char === '\n' || char === '\r')) {
      row.push(field)
      field = ''
      if (char !== separator) {
        if (char === '\r' && text[i + 1] === '\n') i++
        yield row
        row = []
        start = i + 1
      }
    } else field += char
  }
  if (start < text.length) yield [...row,field]
}

// A plain export needs no quote state. Count the delimiters outside the
// viewport without allocating strings or arrays for those rows.
function* plainPage(text, separator, page, sheet) {
  let start = 0, row = 0, count = 1
  const delimiter = separator.charCodeAt(0)
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code === delimiter) { count++; continue }
    if (code !== 10 && code !== 13) continue
    row++
    if (row >= page && row < page + 50) yield { row, values:text.slice(start,i).split(separator) }
    sheet.columnCount = Math.max(sheet.columnCount, count)
    count = 1
    if (code === 13 && text.charCodeAt(i + 1) === 10) i++
    start = i + 1
  }
  if (start < text.length) {
    row++
    if (row >= page && row < page + 50) yield { row, values:text.slice(start).split(separator) }
    sheet.columnCount = Math.max(sheet.columnCount, count)
  }
  sheet.rowCount = row
}

function readTables(data, format, rowStart) {
  if (format === 'xlsx') {
    const pkg = Package.open(data)
    const { sheets } = xlsxWorkbook(pkg)
    // Pre-upgrade revisions and some exports have formulas without any cache.
    // Recover only those missing values in memory, leaving the original bytes intact.
    if (sheets.some(sheet => sheet.formulas && sheet.rows.some(row =>
      Object.values(row.cells).some(cell => cell.f !== undefined && cell.v === undefined)))) {
      recalculateCells(pkg, sheets, { missingOnly:true })
      return xlsxWorkbook(pkg).sheets
    }
    return sheets
  }
  if (!['csv','tsv'].includes(format)) throw new Error('doc/invalid-request')
  const text = decodeText(data), separator = format === 'tsv' ? '\t' : ','
  const sheet = { name:'表格', columnCount:0 }
  if (rowStart && !text.includes('"')) sheet.rows = plainPage(text, separator, rowStart, sheet)
  else sheet.records = records(text, separator)
  return [sheet]
}

function* rowsOf(sheet) {
  if (sheet?.records) {
    let row = 0
    for (const values of sheet.records) yield { row:++row, values }
  } else if (sheet) yield* sheet.rows
}

function* cellsOf(row) {
  if (row.values) {
    for (let i = 0; i < row.values.length; i++) yield [i + 1, { v:row.values[i] }]
  } else {
    for (const [ref, cell] of Object.entries(row.cells)) yield [columnNumber(ref), cell]
  }
}

export function tablePage(data, format, { sheetIndex = 0, rowStart = 1, columnStart = 1 }) {
  const sheets = readTables(data,format,rowStart)
  const sheet = sheets[sheetIndex]
  if (!sheet || !rowStart || !columnStart) throw new Error('doc/invalid-request')
  let rowCount = 0, columnCount = 0, rowEnd = rowStart + 49, columnEnd = columnStart + 15
  const rows = []
  let remaining = 450000
  for (const row of rowsOf(sheet)) {
    rowCount = Math.max(rowCount,row.row)
    const visible = row.row >= rowStart && row.row <= rowEnd
    if (row.values) {
      columnCount = Math.max(columnCount,row.values.length)
      if (!visible) continue
    }
    const cells = {}
    let size = 0
    for (const [column,cell] of cellsOf(row)) {
      columnCount = Math.max(columnCount,column)
      if (!visible || row.row > rowEnd || column < columnStart || column > columnEnd) continue
      const ref = columnName(column) + row.row
      const length = JSON.stringify(cell).length + ref.length + 4
      if (size + length > remaining) {
        if (rows.length) { rowEnd = row.row - 1; size = 0; continue }
        if (column === columnStart) throw new Error('doc/output-limit')
        columnEnd = column - 1
        continue
      }
      size += length
      cells[ref] = cell
    }
    if (row.row <= rowEnd && size) {
      rows.push({ row:row.row, cells })
      remaining -= size
    }
  }
  rowCount = sheet.rowCount ?? rowCount
  columnCount = Math.max(columnCount, sheet.columnCount ?? 0)
  const page = { sheets:sheets.map(item => item.name), sheetIndex, rowStart, columnStart, rowCount, columnCount,
    rowEnd: Math.min(rowEnd,Math.max(rowStart,rowCount)), columnEnd: Math.min(columnEnd,Math.max(columnStart,columnCount)) }
  return { sheets:[{name:sheet.name,rows}], page }
}

function* compareRows(before, after) {
  const a = rowsOf(before), b = rowsOf(after)
  let left = a.next().value, right = b.next().value
  while (left || right) {
    const row = Math.min(left?.row ?? Infinity,right?.row ?? Infinity)
    const old = left?.row === row ? left : null, next = right?.row === row ? right : null
    if (old?.values || next?.values) {
      const length = Math.max(old?.values.length ?? 0, next?.values.length ?? 0)
      for (let i = 0; i < length; i++) {
        const from = old?.values[i], to = next?.values[i]
        if (from !== to) yield { row, index:i+1, before:from, after:to }
      }
    } else {
      const original = old?.cells ?? {}, current = next?.cells ?? {}
      for (const ref of new Set([...Object.keys(original), ...Object.keys(current)])) {
        const from = original[ref], to = current[ref]
        if (from && to && from.v === to.v && from.f === to.f && from.mark === to.mark && from.percent === to.percent) continue
        yield { row, index:columnNumber(ref), before:from && displayCell(from), after:to && displayCell(to) }
      }
    }
    if (old) left = a.next().value
    if (next) right = b.next().value
  }
}

// Scan the complete pair even when only a window of changed cells is requested.
// Avoid sending the two documents or allocating entries for unchanged cells in the main process.
export function compareTables(data, format, { split, offset = 0 }) {
  const before = readTables(data.subarray(0,split),format), after = readTables(data.subarray(split),format)
  const names = new Set([...after,...before].map(item => item.name))
  const changes = []
  let total = 0, remaining = 480000, full = false
  for (const sheet of names) {
    const left = before.find(item=>item.name===sheet), sheetIndex = after.findIndex(item=>item.name===sheet)
    for (const item of compareRows(left,after[sheetIndex])) {
      if (total++ < offset || full) continue
      const column = columnName(item.index), ref = column + item.row
      const id = sheetIndex === -1 ? 'removed:' + before.indexOf(left) + ':' + ref :
        format === 'xlsx' ? 's' + (sheetIndex + 1) + ':' + ref : 'csv:' + item.row + ':' + item.index
      const change = { id, sheet, sheetIndex, row:item.row, column, label:sheet + ' · ' + ref, before:item.before, after:item.after }
      remaining -= JSON.stringify(change).length + 1
      if (remaining < 0) {
        if (!changes.length) throw new Error('doc/output-limit')
        full = true
      } else {
        changes.push(change)
        full = changes.length === 200
      }
    }
  }
  const next = offset + changes.length
  return { changes, total, offset, nextOffset: next < total ? next : null, truncated:false }
}
