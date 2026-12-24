import { columnName } from '../shared/table-position.js'
import { recalculateCells } from './xlsx-calculate.js'
import ExcelJS from 'exceljs'
import { MAX_XLSX_ROWS, MAX_XLSX_COLUMNS, MAX_XLSX_UPDATES, safeFormula } from './xlsx-policy.js'
import { Package } from './package.js'
import { xlsxInventory } from './xlsx.js'
import { childrenOf, elementsOf } from './xml.js'

export const FORMULA_RECALC_NOTE = '已写入公式，复杂重算请使用 Excel 或 WPS 打开'
export const XLSX_WRITE_LIMITS = Object.freeze({
  maxRows: MAX_XLSX_ROWS, maxColumns: MAX_XLSX_COLUMNS, maxUpdates: MAX_XLSX_UPDATES,
  maxCellChars: 32_767, maxMergedCells: 1_048_576,
  maxInputBytes: 50 * 1024 * 1024, maxOutputBytes: 20 * 1024 * 1024,
})
const limit = XLSX_WRITE_LIMITS
const fail = message => { throw Object.assign(new RangeError(message), { code: 'office/xlsx-budget-exceeded' }) }

function addressOf(address) {
  const match = typeof address === 'string' && /^([A-Z]{1,3})([1-9]\d*)$/.exec(address)
  if (!match) throw new TypeError('cell must be an A1 address')
  const column = [...match[1]].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0)
  const row = Number(match[2])
  if (row > limit.maxRows || column > limit.maxColumns) fail('XLSX row/column budget exceeded')
  return { row, column }
}

function valueOf(value) {
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    if (value.length > limit.maxCellChars) fail('XLSX cell text budget exceeded')
    if (/[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u.test(value)) throw new TypeError('Invalid XML text')
    return value
  }
  if (value && typeof value === 'object' && typeof value.formula === 'string') {
    const formula = valueOf(value.formula.replace(/^=/, ''))
    if (!safeFormula(formula)) throw new TypeError('Invalid or unsafe formula')
    const result = value.result === undefined ? undefined : valueOf(value.result)
    if (result !== undefined && result !== null && typeof result === 'object') throw new TypeError('Invalid formula result')
    return { formula, ...(result === undefined ? {} : { result }) }
  }
  throw new TypeError('Cell values must be text, finite numbers, booleans, null or { formula, result? }')
}

function checkWorkbook(workbook) {
  for (const sheet of workbook.worksheets) {
    sheet.eachRow({ includeEmpty: false }, row => {
      if (row.number > limit.maxRows) fail('XLSX row budget exceeded')
      row.eachCell({ includeEmpty: false }, cell => {
        if (cell.col > limit.maxColumns) fail('XLSX cell budget exceeded')
        const text = cell.formula ?? cell.text
        if (text.length > limit.maxCellChars) fail('XLSX cell text budget exceeded')
      })
    })
  }
}

// Bound sparse addresses and merged ranges even when editing the archive directly.
function preflight(buffer) {
  if (!(buffer instanceof Uint8Array)) throw new TypeError('buffer must be a Buffer or Uint8Array')
  if (buffer.byteLength > limit.maxInputBytes) fail('XLSX input budget exceeded')
  const pkg = Package.open(Buffer.from(buffer))
  const inventory = xlsxInventory(pkg)
  const sharedLengths = pkg.has('xl/sharedStrings.xml')
    ? elementsOf(pkg.xml('xl/sharedStrings.xml').documentElement, 'si').map(entry => entry.textContent.length) : []
  const cellSize = cell => {
    const formula = childrenOf(cell, 'f')[0]
    if (formula) return formula.textContent.length
    if (cell.getAttribute('t') === 's') return sharedLengths[Number(cell.textContent)] ?? 0
    return cell.textContent.length
  }
  let mergedCells = 0
  for (const sheet of inventory.sheets) {
    if (!sheet.part || !pkg.has(sheet.part)) throw new Error('Missing worksheet')
    const root = pkg.xml(sheet.part).documentElement
    for (const row of elementsOf(root, 'row')) {
      const n = Number(row.getAttribute('r'))
      if (!Number.isSafeInteger(n) || n < 1 || n > limit.maxRows) fail('XLSX row budget exceeded')
    }
    for (const cell of elementsOf(root, 'c')) {
      addressOf(cell.getAttribute('r'))
      if (cellSize(cell) > limit.maxCellChars) fail('XLSX cell text budget exceeded')
    }
    for (const merge of elementsOf(root, 'mergeCell')) {
      const ends = (merge.getAttribute('ref') ?? '').split(':')
      if (ends.length !== 2) throw new TypeError('Invalid merged range')
      const start = addressOf(ends[0]), end = addressOf(ends[1])
      if (end.row < start.row || end.column < start.column) throw new TypeError('Invalid merged range')
      mergedCells += (end.row - start.row + 1) * (end.column - start.column + 1)
      if (mergedCells > limit.maxMergedCells) fail('XLSX merged cell budget exceeded')
    }
  }
  return { pkg, inventory }
}

function refreshFormulaCaches(pkg) {
  const workbook = pkg.xml('xl/workbook.xml')
  const root = workbook.documentElement
  let properties = childrenOf(root, 'calcPr')[0]
  if (!properties) {
    properties = workbook.createElement('calcPr')
    const following = new Set(['oleSize','customWorkbookViews','pivotCaches','smartTagPr','smartTagTypes','webPublishing','fileRecoveryPr','webPublishObjects','extLst'])
    root.insertBefore(properties, childrenOf(root).find(node => following.has(node.tagName)))
  }
  properties.setAttribute('calcMode', 'auto')
  properties.setAttribute('fullCalcOnLoad', '1')
  properties.setAttribute('forceFullCalc', '1')
  properties.setAttribute('calcCompleted', '0')
  pkg.putXml('xl/workbook.xml', workbook)
  recalculateCells(pkg, xlsxInventory(pkg).sheets)
  // A chain may refer to cells that no longer contain formulas. Let the spreadsheet
  // application rebuild it without altering any external links or other relationships.
  const rels = pkg.relsOf('xl/workbook.xml')
  for (const [id, rel] of rels) {
    if (rel.mode === 'External' || !rel.type.endsWith('/calcChain')) continue
    const part = pkg.targetOf('xl/workbook.xml', rel.target)
    if (part !== 'xl/calcChain.xml') throw new Error('Invalid calculation chain part')
    rels.delete(id)
    pkg.members.delete(part)
    if (pkg.overrides.delete(part)) pkg.typesDirty = true
  }
  const output = pkg.save()
  if (output.length > limit.maxOutputBytes) fail('XLSX output budget exceeded')
  return output
}

async function save(workbook, recalculate = false) {
  checkWorkbook(workbook)
  workbook.calcProperties.fullCalcOnLoad = true
  const buffer = Buffer.from(await workbook.xlsx.writeBuffer())
  if (buffer.length > limit.maxOutputBytes) fail('XLSX output budget exceeded')
  // Enforce the same ZIP budgets on generated workbooks as on incoming ones.
  const pkg = Package.open(buffer)
  return { buffer: recalculate ? refreshFormulaCaches(pkg) : buffer, formulaRecalcNote: FORMULA_RECALC_NOTE }
}

/** sheets: [{ name, headers?: CellValue[], rows?: CellValue[][], cells?: [{ cell, value }] }].
 * Strings (including "=...") stay literal; formulas use { formula: 'SUM(B2:B3)', result?: 3 }.
 */
export async function xlsxCreate({ sheets, recalculate = false } = {}) {
  if (!Array.isArray(sheets) || !sheets.length) throw new TypeError('sheets must be a non-empty array')
  const workbook = new ExcelJS.Workbook()
  const write = (sheet, row, column, value) => {
    const normalized = valueOf(value)
    sheet.getCell(row, column).value = normalized
  }
  for (const spec of sheets) {
    if (typeof spec?.name !== 'string' || !spec.name.trim() || spec.name.length > 31) throw new TypeError('Invalid sheet name')
    const sheet = workbook.addWorksheet(spec.name)
    const rows = spec.rows ?? []
    if (!Array.isArray(rows) || (spec.headers !== undefined && !Array.isArray(spec.headers))) throw new TypeError('Invalid rows or headers')
    const rowCount = rows.length + (spec.headers === undefined ? 0 : 1)
    if (rowCount > limit.maxRows) fail('XLSX row budget exceeded')
    const allRows = spec.headers === undefined ? rows : [spec.headers, ...rows]
    allRows.forEach((row, index) => {
      if (!Array.isArray(row)) throw new TypeError('Each row must be an array')
      if (row.length > limit.maxColumns) fail('XLSX cell budget exceeded')
      row.forEach((value, column) => write(sheet, index + 1, column + 1, value))
    })
    const cells = spec.cells ?? []
    if (!Array.isArray(cells)) throw new TypeError('cells must be an array')
    for (const { cell, value } of cells) {
      const { row, column } = addressOf(cell)
      write(sheet, row, column, value)
    }
  }
  return save(workbook, recalculate)
}

function replaceCell(document, cell, value) {
  const formula = childrenOf(cell, 'f')[0]
  if (formula && ['shared','array','dataTable'].includes(formula.getAttribute('t'))) {
    throw new TypeError('Cannot edit a single member of a grouped formula')
  }
  for (const node of childrenOf(cell)) {
    if (['v','f','is'].includes(node.tagName)) cell.removeChild(node)
  }
  cell.removeAttribute('t')
  if (value === null) return
  const append = tag => cell.insertBefore(document.createElement(tag), cell.firstChild)
  if (typeof value === 'object') {
    append('f').textContent = value.formula
  } else if (typeof value === 'string') {
    // Inline strings keep existing rich/shared strings and their indices intact.
    cell.setAttribute('t', 'inlineStr')
    const text = append('is').appendChild(document.createElement('t'))
    text.setAttribute('xml:space', 'preserve')
    text.textContent = value
  } else {
    if (typeof value === 'boolean') cell.setAttribute('t', 'b')
    append('v').textContent = String(Number(value))
  }
}

function editSheet(state, part, edits) {
  const document = state.pkg.xml(part), root = document.documentElement
  const data = childrenOf(root, 'sheetData')[0]
  if (!data || root.tagName !== 'worksheet') throw new Error('Missing sheet data')
  const rows = new Map(childrenOf(data, 'row').map(row => [Number(row.getAttribute('r')), row]))
  const cells = new Map(elementsOf(data, 'c').map(cell => [cell.getAttribute('r'), cell]))
  const dimension = childrenOf(root, 'dimension')[0]
  let expanded = false, addedRows = false
  const addedCells = new Set()
  for (const edit of edits) {
    let row = rows.get(edit.row)
    if (!row) {
      row = document.createElement('row')
      row.setAttribute('r', edit.row)
      data.appendChild(row)
      addedRows = true
      rows.set(edit.row, row)
    }
    let cell = cells.get(edit.cell)
    if (!cell) {
      cell = document.createElement('c')
      cell.setAttribute('r', edit.cell)
      row.appendChild(cell)
      addedCells.add(row)
      row.removeAttribute('spans')
      cells.set(edit.cell, cell)
      expanded = true
    }
    replaceCell(document, cell, edit.value)
  }
  // Sort once per affected row, preserving the order of duplicate updates and extension nodes.
  const order = (parent, tag, index) => {
    const positions = new Map(parent.childNodes.map(node => [node, node.tagName === tag ? index(node) : Infinity]))
    parent.childNodes.sort((a,b) => positions.get(a) - positions.get(b))
  }
  if (addedRows) order(data, 'row', node => Number(node.getAttribute('r')))
  for (const row of addedCells) order(row, 'c', node => addressOf(node.getAttribute('r')).column)
  if (expanded && dimension) {
    let top = Infinity, left = Infinity, bottom = 0, right = 0
    for (const ref of [...dimension.getAttribute('ref').split(':'), ...cells.keys()]) {
      const { row, column } = addressOf(ref)
      top = Math.min(top, row)
      left = Math.min(left, column)
      bottom = Math.max(bottom, row)
      right = Math.max(right, column)
    }
    dimension.setAttribute('ref', columnName(left) + top + ':' + columnName(right) + bottom)
  }
  state.pkg.putXml(part, document)
}

/** Patch cells in the source package. Refresh cached results, even on other sheets. */
export async function xlsxUpdate({ buffer, operations } = {}) {
  if (!Array.isArray(operations)) throw new TypeError('operations must be an array')
  if (operations.length > limit.maxUpdates) fail('XLSX operation budget exceeded')
  const state = preflight(buffer)
  const parts = new Map(state.inventory.sheets.map(sheet => [sheet.name, sheet.part]))
  const byPart = new Map()
  for (const op of operations) {
    if (typeof op?.sheet !== 'string' || Object.hasOwn(op, 'formula') === Object.hasOwn(op, 'value')) throw new TypeError('Expected sheet and either value or formula')
    const part = parts.get(op.sheet)
    if (!part) throw new Error(`unknown sheet ${op.sheet}`)
    const position = addressOf(op.cell)
    const value = valueOf(Object.hasOwn(op, 'formula') ? { formula: op.formula } : op.value)
    if (!byPart.has(part)) byPart.set(part, [])
    byPart.get(part).push({ ...position, cell: op.cell, value })
  }
  for (const [part, edits] of byPart) editSheet(state, part, edits)
  return { buffer: refreshFormulaCaches(state.pkg), formulaRecalcNote: FORMULA_RECALC_NOTE }
}
