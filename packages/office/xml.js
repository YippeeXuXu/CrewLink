// Small, dependency-free XML tree: enough of the DOM for the Office commands.
const PRESERVE_TAGS = new Set(['w:t', 'w:instrText', 'w:delText', 'a:t', 't'])

export const decode = (text) => text
  .replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"')
  .replace(/&apos;/g, "'")
  .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
  .replace(/&#(\d+);/g, (_, num) => String.fromCodePoint(Number(num)))
  .replace(/&amp;/g, '&')

export const escapeText = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const escapeAttr = (text) => escapeText(text).replace(/"/g, '&quot;')

class Node {
  constructor(type) {
    this.type = type
    this.parentNode = null
    this.ownerDocument = null
  }
}

class TextNode extends Node {
  constructor(data) {
    super('text')
    this.data = String(data ?? '')
  }

  get nodeName() { return '#text' }

  cloneNode() {
    const copy = new TextNode(this.data)
    copy.ownerDocument = this.ownerDocument
    return copy
  }
}

class Element extends Node {
  constructor(tagName) {
    super('element')
    this.tagName = tagName
    this.attributes = []
    this.childNodes = []
  }

  get nodeName() { return this.tagName }
  get children() { return this.childNodes.filter((node) => node.type === 'element') }
  get firstChild() { return this.childNodes[0] ?? null }
  get lastChild() { return this.childNodes[this.childNodes.length - 1] ?? null }

  get nextSibling() {
    if (!this.parentNode) return null
    const list = this.parentNode.childNodes
    return list[list.indexOf(this) + 1] ?? null
  }

  get textContent() {
    let out = ''
    for (const node of this.childNodes) {
      out += node.type === 'text' ? node.data : node.textContent
    }
    return out
  }

  set textContent(value) {
    this.childNodes = []
    const text = new TextNode(value)
    text.parentNode = this
    text.ownerDocument = this.ownerDocument
    this.childNodes.push(text)
  }

  getAttribute(name) {
    const found = this.attributes.find((attr) => attr.name === name)
    return found === undefined ? null : found.value
  }

  setAttribute(name, value) {
    const found = this.attributes.find((attr) => attr.name === name)
    if (found) found.value = String(value)
    else this.attributes.push({ name, value: String(value) })
  }

  removeAttribute(name) {
    this.attributes = this.attributes.filter((attr) => attr.name !== name)
  }

  hasAttribute(name) { return this.attributes.some((attr) => attr.name === name) }

  appendChild(node) {
    if (node.parentNode) node.parentNode.removeChild(node)
    node.parentNode = this
    node.ownerDocument = this.ownerDocument
    this.childNodes.push(node)
    return node
  }

  insertBefore(node, reference) {
    if (node.parentNode) node.parentNode.removeChild(node)
    node.parentNode = this
    node.ownerDocument = this.ownerDocument
    const index = reference ? this.childNodes.indexOf(reference) : -1
    if (index < 0) this.childNodes.push(node)
    else this.childNodes.splice(index, 0, node)
    return node
  }

  removeChild(node) {
    const index = this.childNodes.indexOf(node)
    if (index >= 0) this.childNodes.splice(index, 1)
    node.parentNode = null
    return node
  }

  cloneNode(deep = true) {
    const copy = new Element(this.tagName)
    copy.ownerDocument = this.ownerDocument
    copy.attributes = this.attributes.map((attr) => ({ ...attr }))
    if (deep) for (const child of this.childNodes) copy.appendChild(child.cloneNode(true))
    return copy
  }
}

class Document extends Node {
  constructor() {
    super('document')
    this.documentElement = null
    this.declaration = null
    this.nsMap = {}
    this.ownerDocument = this
  }

  createElement(name) {
    const element = new Element(name)
    element.ownerDocument = this
    return element
  }

  createTextNode(data) {
    const node = new TextNode(data)
    node.ownerDocument = this
    return node
  }

  importNode(node, deep = true) {
    const copy = node.type === 'text' ? new TextNode(node.data) : node.cloneNode(deep)
    copy.ownerDocument = this
    return copy
  }

  appendChild(node) {
    if (node.parentNode) node.parentNode.removeChild(node)
    node.parentNode = this
    node.ownerDocument = this
    this.documentElement = node
    return node
  }
}

const readName = (text, start) => {
  let i = start
  while (i < text.length && !/[\s/>=]/.test(text[i])) i += 1
  return { name: text.slice(start, i), end: i }
}

export function parseXml(source) {
  const text = String(source)
  const doc = new Document()
  let index = 0
  const stack = []
  const push = (node) => {
    if (stack.length === 0) {
      if (node.type === 'element' && !doc.documentElement) {
        doc.documentElement = node
        node.parentNode = doc
      }
      return
    }
    stack[stack.length - 1].appendChild(node)
  }
  while (index < text.length) {
    const lt = text.indexOf('<', index)
    if (lt < 0) {
      push(new TextNode(decode(text.slice(index))))
      break
    }
    if (lt > index) push(new TextNode(decode(text.slice(index, lt))))
    if (text.startsWith('<?', lt)) {
      const end = text.indexOf('?>', lt)
      if (end < 0) throw new Error('unterminated XML declaration')
      const body = text.slice(lt + 2, end)
      if (!doc.declaration && /^xml\s/i.test(body)) doc.declaration = `<?${body}?>`
      index = end + 2
      continue
    }
    if (text.startsWith('<!--', lt)) {
      index = text.indexOf('-->', lt) + 3
      if (index < 3) throw new Error('unterminated XML comment')
      continue
    }
    if (text.startsWith('<![CDATA[', lt)) {
      const end = text.indexOf(']]>', lt)
      if (end < 0) throw new Error('unterminated CDATA')
      push(new TextNode(text.slice(lt + 9, end)))
      index = end + 3
      continue
    }
    if (text.startsWith('<!', lt)) {
      index = text.indexOf('>', lt) + 1
      if (!index) throw new Error('unterminated XML declaration')
      continue
    }
    if (text.startsWith('</', lt)) {
      const end = text.indexOf('>', lt)
      if (end < 0) throw new Error('unterminated XML tag')
      const name = text.slice(lt + 2, end).trim()
      const node = stack.pop()
      if (!node || node.tagName !== name) throw new Error(`mismatched closing tag ${name}`)
      index = end + 1
      continue
    }
    const { name, end } = readName(text, lt + 1)
    const element = doc.createElement(name)
    let i = end
    let selfClosing = false
    while (i < text.length) {
      while (i < text.length && /\s/.test(text[i])) i += 1
      if (text.startsWith('/>', i)) { selfClosing = true; i += 2; break }
      if (text[i] === '>') { i += 1; break }
      const attr = readName(text, i)
      i = attr.end
      while (i < text.length && /\s/.test(text[i])) i += 1
      if (text[i] !== '=') throw new Error(`broken attribute in ${name}`)
      i += 1
      while (i < text.length && /\s/.test(text[i])) i += 1
      const quote = text[i]
      if (quote !== '"' && quote !== "'") throw new Error(`unquoted attribute in ${name}`)
      const close = text.indexOf(quote, i + 1)
      if (close < 0) throw new Error('unterminated XML attribute')
      element.attributes.push({ name: attr.name, value: decode(text.slice(i + 1, close)) })
      i = close + 1
    }
    if (element.attributes.some((attr) => attr.name.startsWith('xmlns:'))) {
      for (const attr of element.attributes) if (attr.name.startsWith('xmlns:')) doc.nsMap[attr.name.slice(6)] = attr.value
    }
    push(element)
    index = i
    if (!selfClosing) stack.push(element)
    else if (stack.length === 0) break
  }
  if (stack.length > 0) throw new Error(`unclosed element ${stack[stack.length - 1].tagName}`)
  if (!doc.documentElement) throw new Error('no root element')
  const prune = (node) => {
    if (node.type !== 'element') return
    const trim = !PRESERVE_TAGS.has(node.tagName) && node.childNodes.some(child => child.type === 'element')
    let kept = 0
    for (const child of node.childNodes) {
      if (trim && child.type === 'text' && !child.data.trim()) { child.parentNode = null; continue }
      node.childNodes[kept++] = child
      if (child.type === 'element') prune(child)
    }
    node.childNodes.length = kept
  }
  prune(doc.documentElement)
  return doc
}

const serializeNode = (node, pretty, depth, out) => {
  if (node.type === 'text') {
    out.push(escapeText(node.data))
    return
  }
  const pad = pretty ? `${'  '.repeat(depth)}` : ''
  const attrs = node.attributes.map((attr) => ` ${attr.name}="${escapeAttr(attr.value)}"`).join('')
  if (node.childNodes.length === 0) {
    out.push(`${pad}<${node.tagName}${attrs}/>`)
    if (pretty) out.push('\n')
    return
  }
  const onlyText = node.childNodes.every((child) => child.type === 'text')
  if (onlyText) {
    out.push(`${pad}<${node.tagName}${attrs}>`)
    for (const child of node.childNodes) serializeNode(child, false, depth, out)
    out.push(`</${node.tagName}>`)
    if (pretty) out.push('\n')
    return
  }
  out.push(`${pad}<${node.tagName}${attrs}>`)
  if (pretty) out.push('\n')
  for (const child of node.childNodes) {
    if (child.type === 'text') {
      if (!child.data.trim()) continue
      out.push(escapeText(child.data))
      continue
    }
    serializeNode(child, pretty, depth + 1, out)
  }
  out.push(`${pad}</${node.tagName}>`)
  if (pretty) out.push('\n')
}

export function serialize(doc, { pretty = false } = {}) {
  const out = []
  if (doc.declaration) out.push(doc.declaration)
  if (pretty) out.push('\n')
  serializeNode(doc.documentElement, pretty, 0, out)
  return out.join('')
}

export const elementsOf = (node, tag) => {
  const found = []
  const walk = (parent) => {
    for (const child of parent.childNodes ?? []) {
      if (child.type !== 'element') continue
      if (!tag || child.tagName === tag) found.push(child)
      walk(child)
    }
  }
  walk(node)
  return found
}

export const childrenOf = (node, tag) => (node.childNodes ?? []).filter((child) => child.type === 'element' && (!tag || child.tagName === tag))

export const textOf = (node) => {
  if (!node) return ''
  if (node.type === 'text') return node.data
  return node.textContent ?? ''
}

export const hasXmlSpace = (element) => {
  const value = element.getAttribute('xml:space')
  return value === 'preserve'
}
