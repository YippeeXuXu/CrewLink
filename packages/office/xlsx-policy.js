export const MAX_XLSX_ROWS = 1_048_576
export const MAX_XLSX_COLUMNS = 16_384
export const MAX_XLSX_UPDATES = 100_000
export const MAX_FORMULA_CHARS = 8192

export function validAddress(column, row) {
  const n = [...column.toUpperCase()].reduce((v,c) => v * 26 + c.charCodeAt(0) - 64, 0)
  return n >= 1 && n <= MAX_XLSX_COLUMNS && Number(row) > 0 && Number(row) <= MAX_XLSX_ROWS
}

export function safeFormula(formula) {
  if (typeof formula !== 'string' || !formula.trim() || formula.length > MAX_FORMULA_CHARS ||
      /[\[\]|\\\r\n]|:\/\//.test(formula)) return false
  // Formula support in the local calculator is independent of what Excel can open.
  // Keep external data, macro calls and references outside the grid out of authored files.
  const code = formula.replace(/"(?:[^"]|"")*"|'(?:[^']|'')*'/g, ' ')
  if (/(?:^|[^\w])(?:EXEC|CALL|REGISTER(?:\.ID)?|RUN|WEBSERVICE|HYPERLINK|RTD|DDE|SQL\.REQUEST)\s*\(/i.test(code)) return false
  for (const [, column, row] of code.matchAll(/(?<![\w.])\$?([a-z]{1,3})\$?(\d+)(?![\w.]|\s*[(!])/gi))
    if (!validAddress(column, row)) return false
  for (const [, first, last] of code.matchAll(/(?<![\w.])\$?([a-z]{1,3})\s*:\s*\$?([a-z]{1,3})(?![\w.!])/gi))
    if (!validAddress(first, 1) || !validAddress(last, 1)) return false
  for (const [, first, last] of code.matchAll(/(?<![\w.])\$?(\d+)\s*:\s*\$?(\d+)(?![\w.])/g))
    if (!validAddress('A', first) || !validAddress('A', last)) return false
  return true
}
