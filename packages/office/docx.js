// Word documents: read blocks, write paragraph/table edits, resolve tracked changes.
import { replaceText } from './precise-edit.js'
import { colorName, commentMark, themeOf } from './marks.js'
import { childrenOf, elementsOf, parseXml, serialize } from './xml.js'

const inAncestor = (element, tags) => {
  let node = element.parentNode
  while (node && node.type === 'element') {
    if (tags.has(node.tagName)) return node
    node = node.parentNode
  }
  return null
}

const highlights = {
  yellow:'黄', red:'红', blue:'蓝', green:'绿', cyan:'青', magenta:'紫', black:'黑', white:'白',
  darkBlue:'深蓝', darkCyan:'深青', darkGreen:'深绿', darkMagenta:'深紫', darkRed:'深红',
  darkYellow:'深黄', darkGray:'深灰', lightGray:'浅灰',
}

function runMark(properties, theme) {
  if (!properties) return ''
  const color = childrenOf(properties,'w:color')[0]
  const shade = childrenOf(properties,'w:shd')[0]
  const highlight = childrenOf(properties,'w:highlight')[0]?.getAttribute('w:val')
  const font = colorName(theme(color?.getAttribute('w:themeColor')) ?? color?.getAttribute('w:val'))
  const fill = shade?.getAttribute('w:val') === 'nil' ? '' :
    colorName(theme(shade?.getAttribute('w:themeFill')) ?? shade?.getAttribute('w:fill'), true)
  return (font ? `[${font}字]` : '') + (Object.hasOwn(highlights, highlight) ? `[${highlights[highlight]}高亮]` : '') +
    (fill && fill !== highlights[highlight] ? `[${fill}底]` : '')
}

const innerText = (element, mode, context) => {
  let out = '', lastMark = ''
  for (const child of element.childNodes ?? []) {
    if (child.type === 'text') { out += child.data; continue }
    const tag = child.tagName
    if (tag === 'w:rPr' || tag === 'w:pPr') continue
    if (tag === 'w:commentRangeStart' || tag === 'w:commentRangeEnd' || tag === 'w:commentReference') {
      const id = child.getAttribute('w:id')
      const note = context.notes.get(id)
      if (note) {
        note.anchorsTo ??= context.anchor
        if (!context.shown.has(id) && (tag !== 'w:commentRangeStart' || !context.ends.has(id))) {
          out += commentMark(note.text)
          context.shown.add(id)
        }
      }
      continue
    }
    if (tag === 'w:delText') { if (mode === 'deleted') out += child.textContent; continue }
    if (tag === 'w:del' || tag === 'w:moveFrom') {
      if (mode === 'changes') out += `{-${innerText(child, 'deleted', context)} (${child.getAttribute('w:author') ?? ''})-}`
      continue
    }
    const text = innerText(child, mode, context)
    if (tag === 'w:ins' && mode === 'changes') out += `{+${text} (${child.getAttribute('w:author') ?? ''})+}`
    else if (tag === 'w:r' && text) {
      const mark = runMark(childrenOf(child,'w:rPr')[0], context.theme)
      out += (mark === lastMark ? '' : mark) + text
      lastMark = mark
    } else out += text
  }
  return out
}

const paragraphText = (p, mode, context) => innerText(p, mode, context).replace(/^\s+/, (m) => (mode === 'changes' ? '' : m))

const styleOf = (p) => {
  const pPr = childrenOf(p, 'w:pPr')[0]
  if (!pPr) return undefined
  const style = childrenOf(pPr, 'w:pStyle')[0]
  return style ? style.getAttribute('w:val') : undefined
}

const deletedMark = (p) => {
  const pPr = childrenOf(p, 'w:pPr')[0]
  if (!pPr) return false
  const rPr = childrenOf(pPr, 'w:rPr')[0]
  return Boolean(rPr && childrenOf(rPr, 'w:del').length > 0)
}

const readTable = (tbl, mode, context) => ({
  rows: childrenOf(tbl, 'w:tr').map((tr) => childrenOf(tr, 'w:tc').map((tc) => {
    const tcPr = childrenOf(tc, 'w:tcPr')[0]
    const span = tcPr ? childrenOf(tcPr, 'w:gridSpan')[0] : undefined
    return { text: childrenOf(tc, 'w:p').map(p => paragraphText(p, mode, context)).join('\n'), gridSpan: span ? Number(span.getAttribute('w:val')) : 1 }
  })),
})

const bodyOf = (doc) => childrenOf(doc.documentElement, 'w:body')[0]

const paragraphList = (doc) => childrenOf(bodyOf(doc), 'w:p')

const partText = (pkg, part) => {
  if (!pkg.has(part)) return ''
  const doc = pkg.xml(part)
  return elementsOf(doc.documentElement, 'w:t').map((t) => t.textContent).join('')
}

const sectionsOf = (pkg, doc) => {
  const sections = []
  const body = bodyOf(doc)
  const rels = pkg.relsOf('word/document.xml')
  const push = (sectPr) => {
    for (const ref of elementsOf(sectPr)) {
      if (ref.tagName !== 'w:headerReference' && ref.tagName !== 'w:footerReference') continue
      const id = ref.getAttribute('r:id')
      const rel = id ? rels.get(id) : undefined
      if (!rel) continue
      sections.push({ kind: ref.tagName === 'w:headerReference' ? 'header' : 'footer', type: ref.getAttribute('w:type'), text: partText(pkg, pkg.targetOf('word/document.xml', rel.target)) })
    }
  }
  for (const child of body.childNodes ?? []) {
    if (child.type === 'element' && child.tagName === 'w:sectPr') push(child)
  }
  for (const p of elementsOf(body, 'w:p')) {
    const pPr = childrenOf(p, 'w:pPr')[0]
    if (pPr) for (const sect of childrenOf(pPr, 'w:sectPr')) push(sect)
  }
  return sections
}

const commentsOf = (pkg) => {
  if (!pkg.has('word/comments.xml')) return []
  const cdoc = pkg.xml('word/comments.xml')
  return elementsOf(cdoc.documentElement, 'w:comment').map((comment) => {
    const id = comment.getAttribute('w:id')
    return { id, author: comment.getAttribute('w:author'), text: elementsOf(comment, 'w:t').map((t) => t.textContent).join('') }
  })
}

export function docxRead(pkg, { changes = false } = {}) {
  const doc = pkg.xml('word/document.xml')
  const body = bodyOf(doc)
  const blocks = []
  const comments = commentsOf(pkg)
  const mode = changes ? 'changes' : 'default'
  const context = { theme: themeOf(pkg,'word'), notes: new Map(comments.map(c => [c.id,c])), shown: new Set(),
    ends: new Set(comments.length ? elementsOf(body,'w:commentRangeEnd').map(node => node.getAttribute('w:id')) : []) }
  let pCount = 0
  let tCount = 0
  for (const child of body.childNodes ?? []) {
    if (child.type !== 'element') continue
    if (child.tagName === 'w:p') {
      context.anchor = `p${++pCount}`
      const properties = childrenOf(child, 'w:pPr')[0]
      const numbering = properties && childrenOf(properties, 'w:numPr')[0]
      const listId = numbering && childrenOf(numbering, 'w:numId')[0]?.getAttribute('w:val')
      const paragraphId = child.getAttribute('w14:paraId')
      blocks.push({ id: `p${pCount}`, ...(paragraphId && { paragraphId }), ...(listId && listId !== '0' ? { listId } : {}), type: 'paragraph', text: paragraphText(child, mode, context), style: styleOf(child), deletedParagraphMark: deletedMark(child) })
    } else if (child.tagName === 'w:tbl') {
      context.anchor = `t${++tCount}`
      blocks.push({ id: `t${tCount}`, type: 'table', ...readTable(child, mode, context) })
    }
  }
  const byId = comments.length && new Map(blocks.map(block => [block.id,block]))
  for (const comment of comments) {
    const block = byId.get(comment.anchorsTo)
    if (block) (block.comments ??= []).push(comment)
  }
  return { blocks, sections: sectionsOf(pkg, doc), comments }
}

// ── tracked changes ────────────────────────────────────────────────────────

const unwrap = (element) => {
  const parent = element.parentNode
  const index = parent.childNodes.indexOf(element)
  const children = [...element.childNodes]
  for (const child of children) {
    parent.insertBefore(child, element)
  }
  parent.removeChild(element)
  return index
}

const restoreRPr = (run) => {
  const rPr = childrenOf(run, 'w:rPr')[0]
  if (!rPr) return
  const change = childrenOf(rPr, 'w:rPrChange')[0]
  if (!change) return
  const stored = childrenOf(change, 'w:rPr')[0]
  const kept = rPr.childNodes.filter((node) => node.type === 'element' && node.tagName !== 'w:rPrChange')
  for (const node of kept) rPr.removeChild(node)
  if (stored) for (const node of stored.childNodes) rPr.appendChild(node)
  rPr.removeChild(change)
}

const mergeNext = (p) => {
  const parent = p.parentNode
  const index = parent.childNodes.indexOf(p)
  const next = parent.childNodes.slice(index + 1).find((node) => node.type === 'element' && node.tagName === 'w:p')
  if (!next) {
    const pPr = childrenOf(p, 'w:pPr')[0]
    if (pPr) { const rPr = childrenOf(pPr, 'w:rPr')[0]; if (rPr) { const del = childrenOf(rPr, 'w:del')[0]; if (del) rPr.removeChild(del) } }
    return
  }
  const pPr = childrenOf(p, 'w:pPr')[0]
  if (pPr) { const rPr = childrenOf(pPr, 'w:rPr')[0]; if (rPr) { const del = childrenOf(rPr, 'w:del')[0]; if (del) rPr.removeChild(del) } }
  const nextPPr = childrenOf(next, 'w:pPr')[0]
  const moving = [...p.childNodes].filter((node) => node.type === 'element' && node !== pPr)
  const reference = next.childNodes.find((node) => node !== nextPPr) ?? null
  for (const node of moving) next.insertBefore(node, reference)
  parent.removeChild(p)
}

export function resolveChanges(doc, accept) {
  const walk = (node) => {
    for (const child of [...(node.childNodes ?? [])]) {
      if (child.type !== 'element') continue
      walk(child)
      if (child.tagName === 'w:rPrChange') {
        if (!accept) restoreRPr(child.parentNode?.tagName === 'w:rPr' ? child.parentNode.parentNode : child.parentNode)
        else child.parentNode.removeChild(child)
        continue
      }
      if (child.tagName === 'w:ins') {
        if (accept) unwrap(child)
        else child.parentNode.removeChild(child)
        continue
      }
      if (child.tagName === 'w:del') {
        if (child.parentNode?.tagName === 'w:rPr' && child.parentNode?.parentNode?.tagName === 'w:pPr') continue
        if (accept) child.parentNode.removeChild(child)
        else {
          for (const delText of elementsOf(child, 'w:delText')) {
            const t = child.ownerDocument.createElement('w:t')
            t.setAttribute('xml:space', 'preserve')
            t.textContent = delText.textContent
            delText.parentNode.insertBefore(t, delText)
            delText.parentNode.removeChild(delText)
          }
          unwrap(child)
        }
        continue
      }
      if (child.tagName === 'w:moveTo') {
        if (accept) unwrap(child)
        else child.parentNode.removeChild(child)
        continue
      }
      if (child.tagName === 'w:moveFrom') {
        if (accept) child.parentNode.removeChild(child)
        else unwrap(child)
        continue
      }
      if (child.tagName === 'w:sectPrChange') {
        if (!accept) {
          const stored = childrenOf(child, 'w:sectPr')[0]
          const sectPr = child.parentNode
          const children = stored ? [...stored.childNodes] : []
          for (const node of children) sectPr.insertBefore(node, child)
          sectPr.removeChild(child)
        } else child.parentNode.removeChild(child)
        continue
      }
    }
  }
  walk(doc.documentElement)
  for (const p of elementsOf(doc.documentElement, 'w:p')) {
    if (!deletedMark(p)) continue
    if (accept) mergeNext(p)
    else {
      const pPr = childrenOf(p, 'w:pPr')[0]
      const rPr = childrenOf(pPr, 'w:rPr')[0]
      const del = childrenOf(rPr, 'w:del')[0]
      if (del) rPr.removeChild(del)
    }
  }
  return doc
}

// ── editing ────────────────────────────────────────────────────────────────

const cloneRPr = (run) => {
  const rPr = childrenOf(run, 'w:rPr')[0]
  return rPr ? rPr.cloneNode(true) : null
}

const makeRun = (doc, text, rPr) => {
  const run = doc.createElement('w:r')
  if (rPr) run.appendChild(rPr.cloneNode(true))
  const t = doc.createElement('w:t')
  if (/^\s|\s$/.test(text) || /  /.test(text)) t.setAttribute('xml:space', 'preserve')
  t.textContent = text
  run.appendChild(t)
  return run
}

const flowChars = (p) => {
  const chars = []
  const walk = (node) => {
    for (const child of node.childNodes ?? []) {
      if (child.type === 'text') continue
      if (child.tagName === 'w:del' || child.tagName === 'w:moveFrom' || child.tagName === 'w:rPr' || child.tagName === 'w:pPr') continue
      if (child.tagName === 'w:t' || child.tagName === 'w:instrText') {
        const run = child.parentNode
        const rPr = cloneRPr(run)
        for (const ch of child.textContent) chars.push({ ch, rPr })
        continue
      }
      walk(child)
    }
  }
  walk(p)
  return chars
}

const rebuildParagraph = (p, chars) => {
  const doc = p.ownerDocument
  for (const child of [...p.childNodes]) if (child.type === 'element' && child.tagName !== 'w:pPr') p.removeChild(child)
  let current = null
  let run = null
  for (const entry of chars) {
    const key = entry.rPr ? JSON.stringify(entry.rPr.attributes) + entry.rPr.childNodes.map((node) => node.tagName ?? '').join(',') + entry.rPr.childNodes.length + (entry.rPr.textContent ?? '') : ''
    if (!run || key !== current || entry.boundary) {
      run = doc.createElement('w:r')
      if (entry.rPr) run.appendChild(entry.rPr.cloneNode(true))
      p.appendChild(run)
      current = key
    }
    let t = childrenOf(run, 'w:t').at(-1)
    if (!t) { t = doc.createElement('w:t'); run.appendChild(t) }
    t.textContent += entry.ch
    if (/^\s|\s$/.test(t.textContent) || /  /.test(t.textContent)) t.setAttribute('xml:space', 'preserve')
  }
}

const expandReplacement = (template, match) => {
  let out = ''
  for (let i = 0; i < template.length; i += 1) {
    const ch = template[i]
    if (ch !== '$') { out += ch; continue }
    const next = template[i + 1]
    if (next === '$') { out += '$'; i += 1; continue }
    if (next === '&') { out += match[0]; i += 1; continue }
    if (next >= '0' && next <= '9') {
      let digits = next
      while (template[i + 2] === undefined ? false : false) break
      const two = template[i + 2]
      if (two >= '0' && two <= '9' && match[Number(digits + two)] !== undefined) { digits += two; i += 1 }
      out += match[Number(digits)] ?? ''
      i += 1
      continue
    }
    out += ch
  }
  return out
}

const replaceInParagraph = (p, find, withText, regex) => {
  const chars = flowChars(p)
  const text = chars.map((entry) => entry.ch).join('')
  const pattern = regex ? new RegExp(find, 'g') : undefined
  const matches = []
  if (regex) {
    for (const match of text.matchAll(pattern)) matches.push({ start: match.index, end: match.index + match[0].length, captures: match })
  } else {
    let from = 0
    for (;;) {
      const at = text.indexOf(find, from)
      if (at < 0) break
      matches.push({ start: at, end: at + find.length, value: find })
      from = at + find.length
    }
  }
  if (matches.length === 0) return false
  const out = []
  let cursor = 0
  for (const match of matches) {
    if (match.start < cursor) continue
    const replacement = regex ? expandReplacement(withText, match.captures) : withText
    for (let i = cursor; i < match.start; i += 1) out.push(chars[i])
    const style = chars[match.start]?.rPr ?? chars[match.start - 1]?.rPr ?? null
    const pieces = [...replacement]
    pieces.forEach((ch, index) => out.push({ ch, rPr: style, boundary: index === 0 }))
    cursor = match.end
    if (cursor < chars.length) chars[cursor].boundary = true
  }
  for (let i = cursor; i < chars.length; i += 1) out.push(chars[i])
  rebuildParagraph(p, out)
  return true
}

const findParagraph = (doc, id, snapshot) => {
  const match = /^p(\d+)$/.exec(String(id ?? ''))
  if (!match) throw new Error(`unknown paragraph ${id}`)
  const list = snapshot ?? paragraphList(doc)
  const index = Number(match[1]) - 1
  const p = list[index]
  if (!p || !p.parentNode) throw new Error(`unknown paragraph ${id}`)
  return p
}

const insertParagraph = (doc, anchor, side, text, style) => {
  const body = bodyOf(doc)
  const p = doc.createElement('w:p')
  const pPr = doc.createElement('w:pPr')
  if (style) {
    const pStyle = doc.createElement('w:pStyle')
    pStyle.setAttribute('w:val', style)
    pPr.appendChild(pStyle)
  }
  if (pPr.childNodes.length > 0) p.appendChild(pPr)
  p.appendChild(makeRun(doc, text, null))
  if (anchor && side === 'before') anchor.parentNode.insertBefore(p, anchor)
  else if (anchor) anchor.parentNode.insertBefore(p, anchor.nextSibling)
  else body.insertBefore(p, childrenOf(body, 'w:sectPr')[0] ?? null)
  return p
}

const addComment = (pkg, id) => {
  let doc
  if (pkg.has('word/comments.xml')) doc = pkg.xml('word/comments.xml')
  else {
    doc = parseXml('<w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"></w:comments>')
    pkg.put('word/comments.xml', serialize(doc))
    pkg.override('word/comments.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml')
    pkg.relsOf('word/document.xml').set('rIdComments', { id: 'rIdComments', type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments', target: 'comments.xml', mode: 'Internal' })
  }
  const comment = doc.createElement('w:comment')
  comment.setAttribute('w:id', String(id))
  return { doc, comment }
}

const commentText = (doc, text, author) => {
  const p = doc.createElement('w:p')
  const run = doc.createElement('w:r')
  const t = doc.createElement('w:t')
  t.textContent = text
  run.appendChild(t)
  p.appendChild(run)
  return p
}

const splitRunAt = (run, offset) => {
  // split w:r at a character offset of its text; returns [left, right] runs
  const doc = run.ownerDocument
  const texts = elementsOf(run, 'w:t')
  let remaining = offset
  const left = doc.createElement('w:r')
  const right = doc.createElement('w:r')
  const rPr = childrenOf(run, 'w:rPr')[0]
  if (rPr) { left.appendChild(rPr.cloneNode(true)); right.appendChild(rPr.cloneNode(true)) }
  for (const t of texts) {
    const text = t.textContent
    if (remaining >= text.length) {
      const copy = t.cloneNode(true); left.appendChild(copy); remaining -= text.length
    } else if (remaining <= 0) {
      const copy = t.cloneNode(true); right.appendChild(copy)
    } else {
      const l = t.cloneNode(false); l.textContent = text.slice(0, remaining); l.setAttribute('xml:space', 'preserve')
      const r = t.cloneNode(false); r.textContent = text.slice(remaining); r.setAttribute('xml:space', 'preserve')
      left.appendChild(l); right.appendChild(r); remaining = 0
    }
  }
  run.parentNode.insertBefore(left, run)
  run.parentNode.insertBefore(right, run)
  run.parentNode.removeChild(run)
  return [left, right]
}

const runLength = (run) => elementsOf(run, 'w:t').reduce((sum, t) => sum + t.textContent.length, 0)

const textRuns = (p) => elementsOf(p, 'w:r').filter((run) => !inAncestor(run, new Set(['w:del', 'w:moveFrom'])))

const splitAtPosition = (p, pos) => {
  let offset = 0
  for (const run of textRuns(p)) {
    const length = runLength(run)
    if (pos > offset && pos < offset + length) return splitRunAt(run, pos - offset)[1]
    if (pos === offset) return run
    offset += length
  }
  return null
}

const wrapComment = (doc, p, anchorText, commentId) => {
  const text = flowChars(p).map((entry) => entry.ch).join('')
  const start = text.indexOf(anchorText)
  if (start < 0) throw new Error(`anchor not found: ${anchorText}`)
  const end = start + anchorText.length
  const first = splitAtPosition(p, start)
  if (!first) throw new Error(`anchor not found: ${anchorText}`)
  if (end < text.length) splitAtPosition(p, end)
  // re-find both edges: splitting the second edge can replace the run the first edge points at
  const startRun = splitAtPosition(p, start)
  const endRun = end < text.length ? splitAtPosition(p, end) : null
  if (!startRun) throw new Error(`anchor not found: ${anchorText}`)
  const lastRun = elementsOf(p, 'w:r').filter((run) => run.parentNode === p || run.parentNode?.tagName === 'w:hyperlink').at(-1)
  const rangeStart = doc.createElement('w:commentRangeStart')
  rangeStart.setAttribute('w:id', String(commentId))
  startRun.parentNode.insertBefore(rangeStart, startRun)
  const rangeEnd = doc.createElement('w:commentRangeEnd')
  rangeEnd.setAttribute('w:id', String(commentId))
  const tail = endRun ?? lastRun
  tail.parentNode.insertBefore(rangeEnd, endRun ?? tail.nextSibling ?? null)
  const refRun = doc.createElement('w:r')
  const ref = doc.createElement('w:commentReference')
  ref.setAttribute('w:id', String(commentId))
  refRun.appendChild(ref)
  rangeEnd.parentNode.insertBefore(refRun, rangeEnd.nextSibling)
}

const setCell = (doc, tableIndex, row, col, text) => {
  const tables = elementsOf(bodyOf(doc), 'w:tbl').filter((tbl) => !inAncestor(tbl, new Set(['w:tbl'])))
  const tbl = tables[tableIndex - 1]
  if (!tbl) throw new Error(`unknown table ${tableIndex}`)
  const tr = childrenOf(tbl, 'w:tr')[row - 1]
  if (!tr) throw new Error(`unknown row ${row}`)
  const tc = childrenOf(tr, 'w:tc')[col - 1]
  if (!tc) throw new Error(`unknown cell ${col}`)
  const p = childrenOf(tc, 'w:p')[0] ?? tc.appendChild(doc.createElement('w:p'))
  const existing = elementsOf(p, 'w:r')[0]
  const rPr = existing ? cloneRPr(existing) : null
  for (const child of [...p.childNodes]) if (child.type === 'element' && child.tagName !== 'w:pPr') p.removeChild(child)
  p.appendChild(makeRun(doc, text, rPr))
}

const setField = (doc, match, value) => {
  let done = false
  for (const p of elementsOf(bodyOf(doc), 'w:p')) {
    const runs = childrenOf(p, 'w:r')
    let state = null
    let instruction = ''
    let resultRuns = []
    for (const run of runs) {
      const fld = childrenOf(run, 'w:fldChar')[0]
      if (fld) {
        const type = fld.getAttribute('w:fldCharType')
        if (type === 'begin') { state = 'instr'; instruction = ''; resultRuns = [] }
        else if (type === 'separate') state = 'result'
        else if (type === 'end') {
          if (instruction.includes(match) && !done) {
            const t = resultRuns.flatMap((r) => elementsOf(r, 'w:t')).find(Boolean)
            if (t) { t.textContent = value; done = true } else if (resultRuns[0]) { resultRuns[0].appendChild(makeText(doc, value)) }
          }
          state = null
        }
        continue
      }
      const instr = childrenOf(run, 'w:instrText')[0]
      if (instr && state === 'instr') { instruction += instr.textContent; continue }
      if (state === 'result') resultRuns.push(run)
    }
  }
  if (!done) throw new Error(`field not found: ${match}`)
}

const makeText = (doc, value) => {
  const t = doc.createElement('w:t')
  t.textContent = value
  return t
}

function* wordGroups(doc, edit) {
  let paragraphIndex = 0, tableIndex = 0
  for (const block of childrenOf(bodyOf(doc))) {
    if (block.tagName === 'w:p') {
      paragraphIndex++
      if (edit.tableIndex || !matchesParagraph(block, paragraphIndex, edit)) continue
      const paragraphId = block.getAttribute('w14:paraId') || 'p' + paragraphIndex
      yield* runs(block, { paragraphIndex, paragraphId })
    } else if (block.tagName === 'w:tbl') {
      tableIndex++
      if (edit.paragraphId || edit.paragraphIndex || (edit.tableIndex && tableIndex !== edit.tableIndex)) continue
      for (const [r, row] of childrenOf(block, 'w:tr').entries()) {
        if (edit.row && edit.row !== r + 1) continue
        for (const [c, cell] of childrenOf(row, 'w:tc').entries()) {
          if (edit.column && edit.column !== c + 1) continue
          for (const p of childrenOf(cell, 'w:p')) yield* runs(p, { tableIndex, row: r + 1, column: c + 1 })
        }
      }
    }
  }
  function* runs(p, location) {
    let nodes = []
    function* visit(node) {
      for (const child of childrenOf(node)) {
        if (child.tagName === 'w:t') nodes.push(child)
        else if (['w:tab','w:br','w:cr','w:fldChar','w:drawing','w:instrText'].includes(child.tagName)) {
          if (nodes.length) yield { nodes, location }
          nodes = []
        } else if (!['w:del','w:moveFrom','w:pPr','w:rPr'].includes(child.tagName)) yield* visit(child)
      }
    }
    yield* visit(p)
    if (nodes.length) yield { nodes, location }
  }
}

function matchesParagraph(p, index, { paragraphIndex, paragraphId }) {
  return (!paragraphIndex || paragraphIndex === index) && (!paragraphId ||
    paragraphId === 'p' + index || paragraphId === p.getAttribute('w14:paraId'))
}

export function reviseWord(pkg, { replacements = [], paragraphEdits = [], replaceAll }) {
  const doc = pkg.xml('word/document.xml')
  const budget = { remaining: 2_000_000 }
  for (const edit of replacements) replaceText(wordGroups(doc, edit), { replaceAll, ...edit }, budget)
  for (const edit of paragraphEdits) {
    const matches = paragraphList(doc).filter((p, i) => matchesParagraph(p, i + 1, edit))
    if (matches.length !== 1) throw new Error('doc/invalid-request')
    const [anchor] = matches
    if (edit.action === 'delete') anchor.parentNode.removeChild(anchor)
    else insertParagraph(doc, anchor, edit.side ?? 'before', edit.text, styleOf(anchor))
  }
  pkg.putXml('word/document.xml', doc)
  return pkg.save()
}

export function docxEdit(pkg, ops) {
  const doc = pkg.xml('word/document.xml')
  const snapshot = [...paragraphList(doc)]
  const changed = new Set()
  ops.forEach((op, index) => {
    try {
      const [name, args = {}] = Object.entries(op)[0] ?? []
      if (name === 'replace' && !args.regex) {
        replaceText(wordGroups(doc, args), { ...args, text: args.with }, { remaining: 2_000_000 })
        changed.add('word/document.xml')
      } else if (name === 'replace') {
        for (const p of paragraphList(doc)) {
          if (replaceInParagraph(p, args.find, args.with, args.regex)) changed.add('word/document.xml')
        }
      } else if (name === 'delete') {
        for (const id of args.paragraphs ?? []) {
          const p = findParagraph(doc, id, snapshot)
          p.parentNode.removeChild(p)
          changed.add('word/document.xml')
        }
      } else if (name === 'insert') {
        const anchor = args.after ? findParagraph(doc, args.after, snapshot) : args.before ? findParagraph(doc, args.before, snapshot) : null
        let style = args.style
        if (args.like) style = styleOf(findParagraph(doc, args.like, snapshot))
        insertParagraph(doc, anchor, args.after ? 'after' : 'before', args.text ?? '', style)
        changed.add('word/document.xml')
      } else if (name === 'comment') {
        const id = nextCommentId(pkg)
        const { doc: cdoc, comment } = addComment(pkg, id)
        comment.setAttribute('w:author', args.author ?? 'Reviewer')
        comment.setAttribute('w:initials', (args.author ?? 'R').slice(0, 1))
        comment.appendChild(commentText(cdoc, args.text ?? '', args.author))
        cdoc.documentElement.appendChild(comment)
        pkg.putXml('word/comments.xml', cdoc)
        const p = findParagraph(doc, args.paragraph, snapshot)
        if (args.anchor) wrapComment(doc, p, args.anchor, id)
        else wrapWhole(doc, p, id)
        changed.add('word/document.xml').add('word/comments.xml')
      } else if (name === 'set_cell') {
        setCell(doc, args.table, args.row, args.col, args.text)
        changed.add('word/document.xml')
      } else if (name === 'set_field') {
        setField(doc, args.match, args.value)
        changed.add('word/document.xml')
      } else if (name === 'accept_changes' || name === 'reject_changes') {
        resolveChanges(doc, name === 'accept_changes')
        changed.add('word/document.xml')
      } else {
        throw new Error(`unknown op ${name}`)
      }
    } catch (error) {
      if (error.candidates) throw error
      throw new Error(`op ${index}: ${error.message}`)
    }
  })
  if (changed.has('word/document.xml')) pkg.putXml('word/document.xml', doc)
  return { changed: [...changed] }
}

const wrapWhole = (doc, p, commentId) => {
  const rangeStart = doc.createElement('w:commentRangeStart')
  rangeStart.setAttribute('w:id', String(commentId))
  const pPr = childrenOf(p, 'w:pPr')[0]
  p.insertBefore(rangeStart, pPr ? pPr.nextSibling : p.firstChild)
  const rangeEnd = doc.createElement('w:commentRangeEnd')
  rangeEnd.setAttribute('w:id', String(commentId))
  p.appendChild(rangeEnd)
  const refRun = doc.createElement('w:r')
  const ref = doc.createElement('w:commentReference')
  ref.setAttribute('w:id', String(commentId))
  refRun.appendChild(ref)
  p.appendChild(refRun)
}

const nextCommentId = (pkg) => {
  if (!pkg.has('word/comments.xml')) return 0
  const ids = elementsOf(pkg.xml('word/comments.xml').documentElement, 'w:comment').map((c) => Number(c.getAttribute('w:id') ?? -1))
  return (ids.length ? Math.max(...ids) : -1) + 1
}

export const docxFields = (pkg) => {
  const doc = pkg.xml('word/document.xml')
  const fields = []
  for (const p of elementsOf(bodyOf(doc), 'w:p')) {
    let state = null
    let instruction = ''
    let result = ''
    for (const run of childrenOf(p, 'w:r')) {
      const fld = childrenOf(run, 'w:fldChar')[0]
      if (fld) {
        const type = fld.getAttribute('w:fldCharType')
        if (type === 'begin') { state = 'instr'; instruction = ''; result = '' }
        else if (type === 'separate') state = 'result'
        else if (type === 'end') { if (instruction) fields.push({ instruction: instruction.trim(), result }); state = null }
        continue
      }
      if (state === 'instr') instruction += elementsOf(run, 'w:instrText').map((t) => t.textContent).join('')
      else if (state === 'result') result += elementsOf(run, 'w:t').map((t) => t.textContent).join('')
    }
  }
  return fields
}
