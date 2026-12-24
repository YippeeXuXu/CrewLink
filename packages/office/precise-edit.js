// Each group is a contiguous stretch of styled text in a single paragraph.
// Locate first, then patch only the affected text nodes, preserving surrounding runs.
export function replaceText(groups, { find, text, occurrence, replaceAll }, budget) {
  if (!find || [find, text].some(value => typeof value !== 'string' || /[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u.test(value)))
    throw new Error('doc/invalid-request')
  let total = 0
  const candidates = [], touched = new Set()
  let first
  for (const { nodes, location, part } of groups) {
    const source = nodes.map(node => node.textContent).join('')
    let at = source.indexOf(find)
    if (at < 0) continue
    if (replaceAll) {
      patch(nodes, source, at, true)
      touched.add(part)
      total++
      continue
    }
    while (at >= 0) {
      total++
      if (occurrence === total) {
        patch(nodes, source, at, false)
        return new Set([part])
      }
      if (!occurrence) {
        if (total === 1) first = { nodes, source, at, part }
        if (candidates.length < 100) candidates.push({ ...location, occurrence: total,
          context: source.slice(Math.max(0, at - 32), at + Math.min(80, find.length) + 32) })
      }
      at = source.indexOf(find, at + find.length)
    }
  }
  if (!total || occurrence) throw new Error('doc/edit-text-not-found')
  if (replaceAll) return touched
  if (total > 1) throw Object.assign(new Error('doc/ambiguous-edit'), { candidates, total })
  patch(first.nodes, first.source, first.at, false)
  return new Set([first.part])

  function patch(nodes, source, at, all) {
    let offset = 0, resume = 0
    for (const node of nodes) {
      const end = offset + node.textContent.length
      let cursor = Math.max(resume, offset), result = ''
      while (at >= 0 && at < end) {
        budget.remaining -= text.length
        if (budget.remaining < 0) throw new Error('doc/output-limit')
        result += source.slice(cursor, at) + text
        cursor = resume = at + find.length
        at = all ? source.indexOf(find, resume) : -1
      }
      result += source.slice(cursor, end)
      if (node.textContent !== result) {
        node.textContent = result
        if (node.tagName === 'w:t' && /^\s|\s$/.test(result)) node.setAttribute('xml:space', 'preserve')
      }
      offset = end
    }
  }
}
