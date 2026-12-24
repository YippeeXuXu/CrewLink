import { writeZip } from './zip.js'
import { parseXml, serialize } from './xml.js'

/** Create a minimal OOXML document. The optional title is the first paragraph. */
export function docxCreate({ title, paragraphs = [] } = {}) {
  if (title !== undefined && typeof title !== 'string') throw new TypeError('title must be a string')
  if (!Array.isArray(paragraphs) || paragraphs.some(text => typeof text !== 'string')) {
    throw new TypeError('paragraphs must be an array of strings')
  }
  const texts = title === undefined ? paragraphs : [title, ...paragraphs]
  if (texts.length > 10_000 || texts.reduce((n, text) => n + text.length, 0) > 500_000) {
    throw new RangeError('DOCX paragraph/text budget exceeded')
  }
  const doc = parseXml('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body/></w:document>')
  const body = doc.documentElement.firstChild
  for (const [index, text] of texts.entries()) {
    if (/[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u.test(text)) {
      throw new TypeError('DOCX text contains invalid XML characters')
    }
    const paragraph = doc.createElement('w:p')
    const run = doc.createElement('w:r')
    if (index === 0 && title !== undefined) {
      const properties = doc.createElement('w:rPr')
      properties.appendChild(doc.createElement('w:b'))
      run.appendChild(properties)
    }
    const value = doc.createElement('w:t')
    value.setAttribute('xml:space', 'preserve')
    value.textContent = text
    run.appendChild(value)
    paragraph.appendChild(run)
    body.appendChild(paragraph)
  }
  if (!texts.length) body.appendChild(doc.createElement('w:p'))
  return writeZip([
    { name: '[Content_Types].xml', data: '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>' },
    { name: '_rels/.rels', data: '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>' },
    { name: 'word/document.xml', data: serialize(doc) },
  ])
}
