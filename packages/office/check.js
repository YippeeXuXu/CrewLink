// Package lint: the rules the Office CLI reports and repairs.
import { elementsOf, parseXml } from './xml.js'
import { relsName, resolveTarget } from './package.js'

const REL_ATTRS = new Set(['r:embed', 'r:id', 'r:link', 'r:pict', 'r:dm', 'r:lo', 'r:qs', 'r:cs', 'r:blip'])

const W = 'application/vnd.openxmlformats-officedocument'
const WORD = `${W}.wordprocessingml`
const PPT = `${W}.presentationml`
const SHEET = `${W}.spreadsheetml`

const TABLE = `
word/document.xml|${WORD}.document.main+xml
word/styles.xml|${WORD}.styles+xml
word/stylesWithEffects.xml|application/vnd.ms-word.stylesWithEffects+xml
word/settings.xml|${WORD}.settings+xml
word/webSettings.xml|${WORD}.webSettings+xml
word/fontTable.xml|${WORD}.fontTable+xml
word/numbering.xml|${WORD}.numbering+xml
word/header1.xml|${WORD}.header+xml
word/footer1.xml|${WORD}.footer+xml
word/comments.xml|${WORD}.comments+xml
ppt/presentation.xml|${PPT}.presentation.main+xml
ppt/presProps.xml|${PPT}.presProps+xml
ppt/viewProps.xml|${PPT}.viewProps+xml
ppt/tableStyles.xml|${PPT}.tableStyles+xml
ppt/slideMasters/slideMaster1.xml|${PPT}.slideMaster+xml
ppt/slides/slide1.xml|${PPT}.slide+xml
ppt/slides/slide2.xml|${PPT}.slide+xml
ppt/slides/slide3.xml|${PPT}.slide+xml
ppt/notesSlides/notesSlide1.xml|${PPT}.notesSlide+xml
ppt/notesMasters/notesMaster1.xml|${PPT}.notesMaster+xml
ppt/charts/chart1.xml|${W}.drawingml.chart+xml
ppt/theme/theme1.xml|${W}.theme+xml
ppt/theme/theme2.xml|${W}.theme+xml
xl/workbook.xml|${SHEET}.sheet.main+xml
xl/worksheets/sheet1.xml|${SHEET}.worksheet+xml
xl/styles.xml|${SHEET}.styles+xml
xl/theme/theme1.xml|${W}.theme+xml
docProps/core.xml|application/vnd.openxmlformats-package.core-properties+xml
docProps/app.xml|${W}.extended-properties+xml
`

const EXPECTED = new Map(TABLE.trim().split('\n').map((row) => row.split('|')))

const expectedType = (part) => {
  if (part.endsWith('.rels')) return 'application/vnd.openxmlformats-package.relationships+xml'
  if (EXPECTED.has(part)) return EXPECTED.get(part)
  if (/^ppt\/slideLayouts\/slideLayout\d+\.xml$/.test(part)) return `${PPT}.slideLayout+xml`
  return undefined
}

const parseParts = (pkg) => {
  const docs = new Map()
  const broken = []
  for (const name of pkg.parts) {
    if (!(name.endsWith('.xml') || name.endsWith('.rels'))) continue
    try {
      docs.set(name, parseXml(pkg.get(name).toString('utf8')))
    } catch (error) {
      broken.push({ name, error })
    }
  }
  return { docs, broken }
}

const relsFor = (pkg, part) => pkg.relsOf(part)

export function checkPackage(pkg, against) {
  const findings = []
  const { docs, broken } = parseParts(pkg)
  for (const item of broken) findings.push({ rule: 'malformed-xml', part: item.name, message: item.error.message })

  const parts = pkg.parts
  for (const part of pkg.overrides.keys()) {
    if (!parts.has(part)) findings.push({ rule: 'override-absent-part', part })
  }
  for (const part of parts) {
    const expected = expectedType(part)
    if (!expected) continue
    const actual = pkg.contentType(part)
    if (actual !== expected) findings.push({ rule: 'wrong-content-type', part, expected, actual })
  }
  for (const [name, doc] of docs) {
    if (name.endsWith('.rels')) {
      const rels = relsFor(pkg, partFromRelsName(name))
      if (rels.size === 0) {
        try {
          const parsed = parseXmlDocRels(pkg, name)
          for (const rel of parsed.values()) {
            if (rel.mode === 'External' || !rel.target) continue
            if (!parts.has(resolveTarget(partFromRelsName(name), rel.target))) findings.push({ rule: 'dangling-rel', part: name, id: rel.id })
          }
        } catch { /* malformed-xml already reports */ }
      } else {
        for (const rel of rels.values()) {
          if (rel.mode === 'External' || !rel.target) continue
          if (!parts.has(pkg.targetOf(partFromRelsName(name), rel.target))) findings.push({ rule: 'dangling-rel', part: name, id: rel.id })
        }
      }
      continue
    }
    const rels = relsFor(pkg, name)
    for (const element of elementsOf(doc.documentElement)) {
      for (const attr of element.attributes) {
        if (REL_ATTRS.has(attr.name) && !isInRels(attr.value, rels)) {
          findings.push({ rule: 'unknown-rel-ref', part: name, ref: attr.value })
        }
      }
    }
    for (const t of elementsOf(doc.documentElement, 'w:t')) {
      const text = t.textContent
      if (/^\s|\s$/.test(text) && t.getAttribute('xml:space') !== 'preserve') findings.push({ rule: 'missing-xml-space', part: name })
    }
  }
  if (!against) return findings
  const known = new Set(checkPackage(against).map((f) => `${f.rule}:${f.part}:${f.id ?? ''}`))
  return findings.filter((f) => !known.has(`${f.rule}:${f.part}:${f.id ?? ''}`))
}

const isInRels = (value, rels) => rels.has(value)

const partFromRelsName = (name) => {
  if (name === '_rels/.rels') return ''
  const dir = name.slice(0, name.lastIndexOf('/_rels/'))
  const stem = name.slice(name.lastIndexOf('/') + 1).replace(/\.rels$/, '')
  return dir ? `${dir}/${stem}` : stem
}

const parseXmlDocRels = (pkg, name) => {
  const doc = parseXml(pkg.get(name).toString('utf8'))
  const map = new Map()
  for (const element of elementsOf(doc.documentElement, 'Relationship')) {
    const id = element.getAttribute('Id')
    map.set(id, { id, type: element.getAttribute('Type') ?? '', target: element.getAttribute('Target') ?? '', mode: element.getAttribute('TargetMode') === 'External' ? 'External' : 'Internal' })
  }
  return map
}

export function fixPackage(pkg) {
  const { docs } = parseParts(pkg)
  for (const [part, actual] of pkg.overrides) {
    const expected = expectedType(part)
    if (expected) pkg.override(part, expected)
    else if (!pkg.parts.has(part)) pkg.overrides.delete(part)
  }
  for (const [name, doc] of docs) {
    if (name.endsWith('.rels')) {
      const part = partFromRelsName(name)
      const rels = relsFor(pkg, part)
      for (const rel of [...rels.values()]) {
        if (rel.mode === 'External' || !rel.target) continue
        if (!pkg.parts.has(pkg.targetOf(part, rel.target))) rels.delete(rel.id)
      }
      continue
    }
    for (const t of elementsOf(doc.documentElement, 'w:t')) {
      const text = t.textContent
      if (/^\s|\s$/.test(text) && t.getAttribute('xml:space') !== 'preserve') {
        t.setAttribute('xml:space', 'preserve')
        pkg.putXml(name, doc)
      }
    }
  }
  for (const [part, actual] of pkg.overrides) {
    const expected = expectedType(part)
    if (expected && actual !== expected) pkg.override(part, expected)
  }
  return { remaining: checkPackage(pkg) }
}
