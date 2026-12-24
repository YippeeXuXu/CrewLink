// Excel BIFF and SpreadsheetML share the 64-entry indexed palette.
export const indexedColors = (
  '000000 FFFFFF FF0000 00FF00 0000FF FFFF00 FF00FF 00FFFF ' +
  '000000 FFFFFF FF0000 00FF00 0000FF FFFF00 FF00FF 00FFFF ' +
  '800000 008000 000080 808000 800080 008080 C0C0C0 808080 ' +
  '9999FF 993366 FFFFCC CCFFFF 660066 FF8080 0066CC CCCCFF ' +
  '000080 FF00FF FFFF00 00FFFF 800080 800000 008080 0000FF ' +
  '00CCFF CCFFFF CCFFCC FFFF99 99CCFF FF99CC CC99FF FFCC99 ' +
  '3366FF 33CCCC 99CC00 FFCC00 FF9900 FF6600 666699 969696 ' +
  '003366 339966 003300 333300 993300 993366 333399 333333'
).split(' ')

const themeSlots = ['lt1','dk1','lt2','dk2','accent1','accent2','accent3','accent4','accent5','accent6','hlink','folHlink']
const defaultTheme = ['FFFFFF','000000','EEECE1','1F497D','4F81BD','C0504D','9BBB59','8064A2','4BACC6','F79646','0000FF','800080']

export function themeOf(pkg, folder) {
  const colors = [...defaultTheme]
  const part = folder + '/theme/theme1.xml'
  if (pkg.has(part)) {
    const root = pkg.xml(part).documentElement
    const scheme = root.children.find(node => node.tagName.endsWith('themeElements'))?.children
      .find(node => node.tagName.endsWith('clrScheme'))
    for (const slot of scheme?.children ?? []) {
      const index = themeSlots.indexOf(slot.tagName.split(':').pop())
      const color = slot.children[0]
      if (index >= 0 && color) colors[index] = color.getAttribute('lastClr') ?? color.getAttribute('val') ?? colors[index]
    }
  }
  return slot => colors[Number.isInteger(slot) ? slot : themeSlots.indexOf(slot)]
}

// Use the hue of the original accent for pale tints. Keep unfamiliar colors as hex.
export function colorName(raw, background = false) {
  if (!/^(?:[\da-f]{2})?[\da-f]{6}$/i.test(raw)) return ''
  const hex = raw.slice(-6).toUpperCase()
  if (hex === '000000') return background ? '黑' : ''
  if (hex === 'FFFFFF') return background ? '' : '白'
  const [r,g,b] = hex.match(/../g).map(pair => parseInt(pair,16))
  const high = Math.max(r,g,b), low = Math.min(r,g,b), span = high - low
  if (span <= 8) return !background && high <= 51 ? '' : '灰'
  if (span < 18) return '#' + hex
  const hue = ((high === r ? (g-b)/span : high === g ? 2 + (b-r)/span : 4 + (r-g)/span) * 60 + 360) % 360
  if (hue < 13 || hue >= 345) return '红'
  if (hue < 43) return '橙'
  if (hue < 70) return '黄'
  if (hue < 165) return '绿'
  if (hue < 193) return '青'
  if (hue < 257) return '蓝'
  if (hue < 307) return '紫'
  return '粉'
}

export const commentMark = text => text ? '[批注:' + text.replace(/\s+/g, ' ').trim() + ']' : ''

export function cellMark(style, comment) {
  const { fill, font, bold, strike } = style ?? {}
  if (!fill && !font && !comment) return ''
  return (fill ? '[' + fill + '底]' : '') + (font ? '[' + font + '字]' : '') +
    (bold ? '[加粗]' : '') + (strike ? '[删除线]' : '') + commentMark(comment)
}
