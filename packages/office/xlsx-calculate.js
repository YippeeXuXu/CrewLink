import { columnName } from '../shared/table-position.js'
import { childrenOf, elementsOf } from './xml.js'

// Parse only the supported, deterministic Excel subset. No script execution or external lookup.
const unsupported = () => { throw new Error('Unresolved formula') }
const numeric = value => {
  if (Array.isArray(value) || !Number.isFinite(Number(value))) unsupported()
  return Number(value)
}
const precedence = { '=':1, '<>':1, '<':1, '<=':1, '>':1, '>=':1, '&':2, '+':3, '-':3, '*':4, '/':4, '^':5 }
function binary(op, a, b) {
  if (Array.isArray(a) || Array.isArray(b)) unsupported()
  if (op === '&') return String(a ?? '') + String(b ?? '')
  if (precedence[op] === 1) {
    if (a === null) a = typeof b === 'string' ? '' : 0
    if (b === null) b = typeof a === 'string' ? '' : 0
    if (typeof a !== typeof b) unsupported()
    if (typeof a === 'string') { a = a.toUpperCase(); b = b.toUpperCase() }
    return { '=':a === b, '<>':a !== b, '>':a > b, '<':a < b, '<=':a <= b, '>=':a >= b }[op]
  }
  a = numeric(a); b = numeric(b)
  switch (op) {
    case '+': return a + b
    case '-': return a - b
    case '*': return a * b
    case '/': return numeric(a / b)
    case '^': return numeric(a ** b)
    default: return unsupported()
  }
}

function calculate(formula, sheet, lookup) {
  const token = /\s*("(?:[^"]|"")*"|'(?:[^']|'')*'|(?:\d+(?:\.\d*)?|\.\d+)(?:E[+-]?\d+)?|[\p{L}_$][\p{L}\d_.$]*|<>|<=|>=|[()+\-*/^=<>%,:!&])/iuy
  const source = formula.trim()
  let pos = 0, next
  function advance() {
    const current = next
    if (pos === source.length) next = undefined
    else {
      token.lastIndex = pos
      const match = token.exec(source)
      if (!match) unsupported()
      pos = token.lastIndex
      next = match[1]
    }
    return current
  }
  function expect(value) { if (advance() !== value) unsupported() }
  function atom() {
    const word = advance()
    if (!word) unsupported()
    if (word === '(') {
      const value = expression()
      expect(')')
      return value
    }
    if (word === '-' || word === '+') {
      const value = atom()
      return () => (word === '-' ? -1 : 1) * numeric(value())
    }
    if (word.startsWith('"')) return () => word.slice(1,-1).replaceAll('""','"')
    if (Number.isFinite(Number(word))) return () => Number(word)
    const name = word.toUpperCase()
    if (next === '(') {
      advance()
      const args = []
      if (next !== ')') {
        args.push(expression())
        while (next === ',') { advance(); args.push(expression()) }
      }
      expect(')')
      return () => {
        if (name === 'IF' && [2,3].includes(args.length)) {
          const test = args[0]()
          if (typeof test === 'string' || Array.isArray(test)) unsupported()
          return test ? args[1]() : args.length === 3 ? args[2]() : false
        }
        if (name === 'ABS' && args.length === 1) return Math.abs(numeric(args[0]()))
        if (!['SUM','MIN','MAX','COUNT','AVERAGE'].includes(name)) unsupported()
        let count = 0, sum = 0, min = Infinity, max = -Infinity
        for (const arg of args) {
          const value = arg()
          for (const item of Array.isArray(value) ? value : [value]) {
            if (typeof item !== 'number') continue
            count++
            sum += item
            min = Math.min(min,item)
            max = Math.max(max,item)
          }
        }
        if (name === 'AVERAGE') return numeric(sum / count)
        return { SUM:sum, COUNT:count, MAX:count ? max : 0, MIN:count ? min : 0 }[name]
      }
    }
    if (name === 'TRUE' || name === 'FALSE') return () => name === 'TRUE'
    let target = sheet, address = word
    if (next === '!') {
      advance()
      target = word.startsWith("'") ? word.slice(1,-1).replaceAll("''","'") : word
      address = advance()
    }
    let end
    if (next === ':') { advance(); end = advance(); if (!end) unsupported() }
    return () => lookup(target, address, end)
  }
  function expression(minimum = 1) {
    let left = atom()
    while (next === '%') { advance(); const operand = left; left = () => numeric(operand()) / 100 }
    while (Object.hasOwn(precedence,next) && precedence[next] >= minimum) {
      const op = advance(), a = left, b = expression(precedence[op] + 1)
      left = () => binary(op, a(), b())
    }
    return left
  }
  advance()
  const result = expression()
  if (next !== undefined) unsupported()
  const value = result() ?? 0
  if (Array.isArray(value) || typeof value === 'number' && !Number.isFinite(value) || typeof value === 'string' && value.length > 32767) unsupported()
  return value
}

const addressOf = ref => {
  const address = ref.replaceAll('$','').toUpperCase()
  const match = /^([A-Z]{1,3})([1-9]\d{0,6})$/.exec(address)
  if (!match) unsupported()
  const column = [...match[1]].reduce((n,c) => n * 26 + c.charCodeAt(0) - 64, 0)
  if (column > 16384 || Number(match[2]) > 1048576) unsupported()
  return { address, column, row:Number(match[2]) }
}
export function recalculateCells(pkg, sheets, { missingOnly = false } = {}) {
  if (!sheets.some(sheet => sheet.formulas)) return
  const shared = pkg.has('xl/sharedStrings.xml') ? elementsOf(pkg.xml('xl/sharedStrings.xml').documentElement, 'si')
    .map(item => elementsOf(item, 't').map(node => node.textContent).join('')) : []
  const tables = new Map(), formulas = []
  const pending = Symbol('unresolved')
  for (const sheet of sheets) {
    const table = new Map()
    tables.set(sheet.name.toUpperCase(), table)
    const doc = pkg.xml(sheet.part)
    for (const cell of elementsOf(doc.documentElement, 'c')) {
      const address = cell.getAttribute('r'), f = childrenOf(cell, 'f')[0]
      if (f) {
        const entry = { sheet:sheet.name, doc, cell, f }
        formulas.push(entry)
        table.set(address,entry)
        continue
      }
      const type = cell.getAttribute('t'), raw = childrenOf(cell,'v')[0]?.textContent
      if (type === 'inlineStr') table.set(address, elementsOf(cell,'t').map(node=>node.textContent).join(''))
      else if (raw !== undefined) table.set(address, type === 's' ? shared[Number(raw)] : type === 'b' ? raw === '1'
        : type === 'str' ? raw : type === 'e' ? pending : Number(raw))
    }
  }
  function resolve(value) {
    if (value === pending) unsupported()
    if (!value || typeof value !== 'object') return value ?? null
    if (!Object.hasOwn(value,'result')) {
      value.result = pending // A recursive visit is a cycle, never a stale cached result.
      if (!value.f.getAttribute('t') || value.f.getAttribute('t') === 'normal')
        value.result = calculate(value.f.textContent, value.sheet, lookup)
    }
    if (value.result === pending) unsupported()
    return value.result
  }
  function lookup(name, start, end) {
    const table = tables.get(name.toUpperCase())
    if (!table) unsupported()
    const a = addressOf(start)
    if (!end) return resolve(table.get(a.address))
    const b = addressOf(end)
    const left = Math.min(a.column,b.column), top = Math.min(a.row,b.row)
    const right = Math.max(a.column,b.column), bottom = Math.max(a.row,b.row)
    const values = []
    if ((right-left+1)*(bottom-top+1) > table.size * 2) {
      for (const [ref,value] of table) {
        const {row,column} = addressOf(ref)
        if (row >= top && row <= bottom && column >= left && column <= right) values.push(resolve(value))
      }
    } else for (let col = left; col <= right; col++) {
      const column = columnName(col)
      for (let row = top; row <= bottom; row++) values.push(resolve(table.get(column + row)))
    }
    return values
  }
  for (const entry of formulas) {
    const { cell, doc, f } = entry
    if (missingOnly && childrenOf(cell, 'v')[0]?.textContent) continue
    let value
    try { value = resolve(entry) } catch { value = '待重算' }
    for (const old of childrenOf(cell,'v')) cell.removeChild(old)
    const cached = cell.insertBefore(doc.createElement('v'), f.nextSibling)
    cell.setAttribute('t', typeof value === 'boolean' ? 'b' : typeof value === 'string' ? 'str' : 'n')
    cached.textContent = String(typeof value === 'boolean' ? Number(value) : value)
  }
  for (const sheet of sheets) if (sheet.formulas) pkg.putXml(sheet.part,pkg.xml(sheet.part))
}
