export function columnName(number) {
  let name = ''
  for (let n = number; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + (n - 1) % 26) + name
  return name
}

export function columnNumber(address) {
  let result = 0
  for (const char of address) {
    if (char < 'A' || char > 'Z') break
    result = result * 26 + char.charCodeAt(0) - 64
  }
  return result
}
