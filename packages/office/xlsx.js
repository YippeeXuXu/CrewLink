// Spreadsheets: workbook inventory and cell reads.
import { childrenOf, elementsOf } from './xml.js'
import { cellMark, colorName, indexedColors, themeOf } from './marks.js'

// Ignore literal text, escapes and color directives such as [Red] when classifying numbers.
const formatOperators = code => code.replace(/"[^"]*"|[\\_*].|\[[^\]]*\]/g, '').split(';')[0]
const BUILTIN_DATE = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 30, 36, 45, 46, 47, 50, 57])

const serialToDate = (serial, date1904) => {
  const base = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30)
  const whole = Math.floor(serial)
  const fraction = serial - whole
  const date = new Date(base + whole * 86400000)
  const iso = date.toISOString().slice(0, 10)
  if (fraction <= 0) return iso
  const seconds = Math.round(fraction * 86400)
  return `${iso}T${String(Math.floor(seconds / 3600)).padStart(2, '0')}:${String(Math.floor((seconds % 3600) / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`
}

const stylesOf = (pkg) => {
  const styles = { xfs: [], custom: new Map() }
  if (!pkg.has('xl/styles.xml')) return styles
  const doc = pkg.xml('xl/styles.xml')
  for (const fmt of elementsOf(doc.documentElement, 'numFmt')) styles.custom.set(Number(fmt.getAttribute('numFmtId')), formatOperators(fmt.getAttribute('formatCode') ?? ''))
  const root = doc.documentElement
  const theme = themeOf(pkg, 'xl')
  const parts = (group, tag) => childrenOf(childrenOf(root, group)[0] ?? {}, tag)
  const palette = elementsOf(root, 'indexedColors')[0]?.children.map(node => node.getAttribute('rgb')) ?? []
  const color = (node, background = false) => {
    if (!node || node.getAttribute('auto') === '1') return ''
    const index = node.getAttribute('indexed')
    const rgb = node.getAttribute('rgb') ?? (index !== null ? palette[index] ?? indexedColors[index]
      : node.hasAttribute('theme') ? theme(Number(node.getAttribute('theme'))) : null)
    const tint = Number(node.getAttribute('tint'))
    if (tint === 1) return colorName('FFFFFF', background)
    if (tint === -1) return colorName('000000', background)
    if (tint && /^(?:FF)?(?:000000|FFFFFF)$/i.test(rgb)) return '灰'
    return colorName(rgb, background)
  }
  const fills = parts('fills', 'fill').map(fill => {
    const pattern = childrenOf(fill, 'patternFill')[0]
    if (!pattern || ['none','gray125'].includes(pattern.getAttribute('patternType'))) return ''
    return color(childrenOf(pattern, 'fgColor')[0] ?? childrenOf(pattern, 'bgColor')[0], true)
  })
  const fonts = parts('fonts', 'font').map(font => {
    const enabled = tag => childrenOf(font, tag).some(node => !['0','false','off'].includes(node.getAttribute('val')))
    return { font: color(childrenOf(font, 'color')[0]), bold: enabled('b'), strike: enabled('strike') }
  })
  for (const xf of parts('cellXfs','xf')) {
    const style = { numFmtId: Number(xf.getAttribute('numFmtId')),
      fill: xf.getAttribute('applyFill') === '0' ? '' : fills[Number(xf.getAttribute('fillId'))],
      ...fonts[xf.getAttribute('applyFont') === '0' ? 0 : Number(xf.getAttribute('fontId'))] }
    style.mark = cellMark(style)
    styles.xfs.push(style)
  }
  return styles
}

const date1904Of = (pkg) => {
  const wb = pkg.xml('xl/workbook.xml')
  const pr = childrenOf(wb.documentElement, 'workbookPr')[0]
  const value = pr ? pr.getAttribute('date1904') : null
  return value === '1' || value === 'true'
}

const sheetParts = (pkg) => {
  const wb = pkg.xml('xl/workbook.xml')
  const rels = pkg.relsOf('xl/workbook.xml')
  return elementsOf(wb.documentElement, 'sheet').map((sheet) => {
    const rel = rels.get(sheet.getAttribute('r:id'))
    const part = rel ? pkg.targetOf('xl/workbook.xml', rel.target) : undefined
    return { name: sheet.getAttribute('name'), part, hidden:['hidden','veryHidden'].includes(sheet.getAttribute('state')) }
  })
}

function workbookInfo(pkg) {
  const wb = pkg.xml('xl/workbook.xml')
  const definedNames = elementsOf(wb.documentElement, 'definedName').map(entry => ({ name: entry.getAttribute('name'), value: entry.textContent }))
  return { definedNames, date1904: date1904Of(pkg) }
}

export function xlsxInventory(pkg) {
  const sheets = sheetParts(pkg).map(({ name, part, hidden }) => {
    const info = { name, part, formulas: 0, merged: 0, rows: 0, hidden }
    if (!part || !pkg.has(part)) return info
    const doc = pkg.xml(part)
    info.formulas = elementsOf(doc.documentElement, 'f').length
    const merges = elementsOf(doc.documentElement, 'mergeCells')[0]
    info.merged = merges ? childrenOf(merges, 'mergeCell').length : 0
    info.rows = elementsOf(doc.documentElement, 'row').length
    return info
  })
  return { sheets, ...workbookInfo(pkg) }
}

function commentsOf(pkg, part, fallback) {
  const comments = new Map()
  const rel = [...pkg.relsOf(part).values()].find(r => r.mode !== 'External' && /\/comments$/.test(r.type))
  const path = rel ? pkg.targetOf(part, rel.target) : fallback
  if (!path || !pkg.has(path)) return comments
  for (const node of elementsOf(pkg.xml(path).documentElement, 'comment')) {
    const ref = node.getAttribute('ref')?.replaceAll('$','').toUpperCase()
    const text = elementsOf(node, 't').map(t => t.textContent).join('').trim()
    if (/^[A-Z]{1,3}[1-9]\d*$/.test(ref) && text) comments.set(ref, text)
  }
  return comments
}

function workbookReader(pkg, sheets) {
  const styles = stylesOf(pkg)
  const date1904 = date1904Of(pkg)
  const shared = pkg.has('xl/sharedStrings.xml') ? elementsOf(pkg.xml('xl/sharedStrings.xml').documentElement, 'si')
    .map(si => elementsOf(si, 't').map(t => t.textContent).join('')) : []
  // Relationship targets need not match the sheet number. Only infer an unclaimed part.
  const claimed = new Set()
  for (const sheet of sheets) {
    if (!sheet.part) continue
    for (const rel of pkg.relsOf(sheet.part).values()) {
      if (/\/comments$/.test(rel.type)) claimed.add(pkg.targetOf(sheet.part, rel.target))
    }
  }
  return (target,index,inlineMarks = true) => {
    const numbered = `xl/comments${index + 1}.xml`
    const fallback = index === 0 && !pkg.has(numbered) ? 'xl/comments.xml' : numbered
    const notes = commentsOf(pkg, target.part, claimed.has(fallback) ? undefined : fallback)
    return readSheet(pkg.xml(target.part).documentElement, target.name, { styles, date1904, shared, notes, inlineMarks })
  }
}

export function xlsxWorkbook(pkg) {
  const sheets = sheetParts(pkg)
  const read = workbookReader(pkg, sheets)
  return { sheets: sheets.map((sheet, i) => ({ ...sheet, ...read(sheet, i) })), ...workbookInfo(pkg) }
}

export function xlsxRead(pkg, sheetName) {
  const sheets = sheetParts(pkg)
  const i = sheets.findIndex(sheet => sheet.name === sheetName)
  if (!sheets[i]?.part) throw new Error(`unknown sheet ${sheetName}`)
  // Single-sheet edits compare raw typed cell records. Expose their marks separately.
  return workbookReader(pkg, sheets)(sheets[i], i, false)
}

function readSheet(root, sheetName, { styles, date1904, shared, notes, inlineMarks }) {
  const merges = childrenOf(root,'mergeCells').flatMap(group => childrenOf(group,'mergeCell').map(node => node.getAttribute('ref'))).filter(Boolean)
  const result = { name: sheetName, ...(inlineMarks && { formulas:0, merged:merges.length }), ...(merges.length && { merges }), rows: [] }
  const markCell = (entry,ref,mark) => {
    if (inlineMarks) entry.mark = mark
    else (result.marks ??= {})[ref] = mark
  }
  for (const row of elementsOf(root, 'row')) {
    const cells = {}
    for (const cell of childrenOf(row, 'c')) {
      const ref = cell.getAttribute('r')
      const type = cell.getAttribute('t')
      const style = Number(cell.getAttribute('s') ?? 0)
      const entry = {}
      const f = cell.childNodes.find(node => node.tagName === 'f')
      if (f) {
        entry.f = f.textContent
        if (inlineMarks) result.formulas++
      }
      const v = cell.childNodes.find(node => node.tagName === 'v')
      const is = type === 'inlineStr' && cell.childNodes.find(node => node.tagName === 'is')
      if (type === 'inlineStr' && is) entry.v = elementsOf(is, 't').map((t) => t.textContent).join('')
      else if (type === 's' && v) entry.v = shared[Number(v.textContent)] ?? ''
      else if (type === 'str' && v) entry.v = v.textContent
      else if (type === 'b' && v) entry.v = v.textContent === '1'
      else if (v && v.textContent !== '') {
        const number = Number(v.textContent)
        const fmt = styles.xfs[style]?.numFmtId
        const code = fmt !== undefined ? styles.custom.get(fmt) : undefined
        if (fmt !== undefined && (BUILTIN_DATE.has(fmt) || /[ymd]/i.test(code ?? ''))) entry.v = serialToDate(number, date1904)
        else {
          entry.v = Number.isNaN(number) ? v.textContent : number
          if (fmt === 9 || fmt === 10 || code?.includes('%')) entry.percent = true
        }
      }
      const xf = styles.xfs[style]
      const note = notes.size && notes.get(ref)
      const mark = note ? cellMark(xf, note) : xf?.mark
      if (mark) markCell(entry,ref,mark)
      if (note) notes.delete(ref)
      cells[ref] = entry
    }
    if (Object.keys(cells).length > 0) result.rows.push({ row: Number(row.getAttribute('r')), cells })
  }
  // A note can be the only thing at an address, without even a <c> or <row>.
  if (notes.size) {
    const byRow = new Map(result.rows.map(row => [row.row, row]))
    for (const [ref, note] of notes) {
      const row = Number(ref.match(/\d+$/)[0])
      if (!byRow.has(row)) byRow.set(row, { row, cells: {} })
      const entry = {}
      markCell(entry,ref,cellMark(null, note))
      byRow.get(row).cells[ref] = entry
    }
    result.rows = [...byRow.values()].sort((a,b) => a.row - b.row)
  }
  return result
}
