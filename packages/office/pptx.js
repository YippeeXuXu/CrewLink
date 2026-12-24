import { replaceText } from './precise-edit.js'
// Presentations: inventory, layout checks, clean and slide list edits.
import { posix } from 'node:path'
import { escapeText, childrenOf, elementsOf, parseXml, serialize, textOf } from './xml.js'

const EMU = 914400
const inch = (value) => Number(value) / EMU

const nsRel = (rel) => (rel?.type ?? '').split('/').pop()
const byRel = (pkg, part, kind) => [...pkg.relsOf(part).values()].filter((rel) => nsRel(rel) === kind)
const targetPart = (pkg, part, rel) => (rel ? pkg.targetOf(part, rel.target) : undefined)

const xfrmBox = (xfrm) => {
  const off = xfrm ? elementsOf(xfrm, 'a:off')[0] : undefined
  const ext = xfrm ? elementsOf(xfrm, 'a:ext')[0] : undefined
  if (!off || !ext) return undefined
  return { x: inch(off.getAttribute('x')), y: inch(off.getAttribute('y')), w: inch(ext.getAttribute('cx')), h: inch(ext.getAttribute('cy')) }
}

const groupTransform = (grpSp) => {
  const xfrm = elementsOf(grpSp, 'p:grpSpPr')[0] ? elementsOf(elementsOf(grpSp, 'p:grpSpPr')[0], 'a:xfrm')[0] : undefined
  if (!xfrm) return null
  const off = elementsOf(xfrm, 'a:off')[0]
  const ext = elementsOf(xfrm, 'a:ext')[0]
  const chOff = elementsOf(xfrm, 'a:chOff')[0]
  const chExt = elementsOf(xfrm, 'a:chExt')[0]
  if (!off || !ext) return null
  return {
    ox: Number(off.getAttribute('x')), oy: Number(off.getAttribute('y')),
    ex: Number(ext.getAttribute('cx')) || 1, ey: Number(ext.getAttribute('cy')) || 1,
    cx: chOff ? Number(chOff.getAttribute('x')) : 0, cy: chOff ? Number(chOff.getAttribute('y')) : 0,
    cw: chExt ? Number(chExt.getAttribute('cx')) || 1 : 1, ch: chExt ? Number(chExt.getAttribute('cy')) || 1 : 1,
  }
}

const applyGroup = (box, groups) => {
  let result = { ...box }
  for (const group of [...groups].reverse()) {
    result = {
      x: inch(group.ox + (result.x * EMU - group.cx) * group.ex / group.cw),
      y: inch(group.oy + (result.y * EMU - group.cy) * group.ey / group.ch),
      w: inch(result.w * EMU * group.ex / group.cw),
      h: inch(result.h * EMU * group.ey / group.ch),
    }
  }
  return result
}

const placeholderOf = (sp) => {
  const nv = elementsOf(sp, 'p:nvSpPr')[0]
  const ph = nv ? elementsOf(nv, 'p:ph')[0] : undefined
  if (!ph) return undefined
  return { type: ph.getAttribute('type'), idx: ph.getAttribute('idx') }
}

const layoutPlaceholders = (pkg, layoutPart) => {
  const map = new Map()
  if (!layoutPart || !pkg.has(layoutPart)) return map
  const doc = pkg.xml(layoutPart)
  for (const sp of elementsOf(doc.documentElement, 'p:sp')) {
    const ph = placeholderOf(sp)
    if (!ph) continue
    const box = xfrmBox(elementsOf(elementsOf(sp, 'p:spPr')[0] ?? sp, 'a:xfrm')[0])
    if (box) map.set(`${ph.type ?? 'body'}|${ph.idx ?? ''}`, box)
  }
  return map
}

const shapesOf = (pkg, part, layoutPart) => {
  const doc = pkg.xml(part)
  const spTree = elementsOf(doc.documentElement, 'p:spTree')[0]
  const placeholders = layoutPlaceholders(pkg, layoutPart)
  const shapes = []
  let shapeIndex = 0
  const walk = (node, groups) => {
    for (const child of node.childNodes ?? []) {
      if (child.type !== 'element') continue
      if (child.tagName === 'p:grpSp') {
        const transform = groupTransform(child)
        walk(child, transform ? [...groups, transform] : groups)
        continue
      }
      if (!['p:sp', 'p:pic', 'p:graphicFrame', 'p:cxnSp'].includes(child.tagName)) continue
      const nvName = ['p:nvSpPr', 'p:nvPicPr', 'p:nvGraphicFramePr', 'p:nvCxnSpPr']
        .map((tag) => elementsOf(child, tag)[0]).find(Boolean)
      const cNvPr = nvName ? elementsOf(nvName, 'p:cNvPr')[0] : undefined
      const name = cNvPr ? cNvPr.getAttribute('name') : ''
      const xfrm = child.tagName === 'p:graphicFrame'
        ? elementsOf(child, 'p:xfrm')[0]
        : elementsOf(elementsOf(child, 'p:spPr')[0] ?? child, 'a:xfrm')[0]
      let box = xfrmBox(xfrm)
      if (!box) {
        const ph = placeholderOf(child)
        if (ph) box = placeholders.get(`${ph.type ?? 'body'}|${ph.idx ?? ''}`) ?? placeholders.get(`body|${ph.idx ?? ''}`)
      }
      if (box) box = applyGroup(box, groups)
      const shape = { name, kind: 'shape', box }
      if (child.tagName !== 'p:pic' && elementsOf(child,'a:p').length) {
        shape.shapeIndex = ++shapeIndex
        shape.shapeId = cNvPr?.getAttribute('id')
      }
      if (child.tagName === 'p:pic') {
        shape.kind = 'picture'
        const blip = elementsOf(child, 'a:blip')[0]
        const embed = blip ? blip.getAttribute('r:embed') : null
        if (embed) {
          const rel = pkg.relsOf(part).get(embed)
          shape.media = targetPart(pkg, part, rel)
        }
      }
      if (child.tagName === 'p:graphicFrame') {
        const data = elementsOf(child, 'a:graphicData')[0]
        const uri = data ? data.getAttribute('uri') : ''
        if (/\/chart$/.test(uri ?? '')) shape.kind = 'chart'
        else if (/\/table$/.test(uri ?? '')) shape.kind = 'table'
        else if (/\/diagram$/.test(uri ?? '')) shape.kind = 'diagram'
      }
      shapes.push(shape)
      walk(child, groups)
    }
  }
  if (spTree) walk(spTree, [])
  return shapes
}

const noteBody = doc => elementsOf(doc.documentElement, 'p:sp').find(sp => {
  const ph = placeholderOf(sp)
  return ph && (ph.type === 'body' || (!ph.type && ph.idx === '1'))
})

const notesText = (pkg, part) => {
  const rel = byRel(pkg, part, 'notesSlide')[0]
  const notesPart = targetPart(pkg, part, rel)
  if (!notesPart || !pkg.has(notesPart)) return ''
  const body = noteBody(pkg.xml(notesPart))
  if (!body) return ''
  return elementsOf(body, 'a:p').map(p => elementsOf(p, 'a:t').map(t => t.textContent).join('')).join('\n')
}

export function pptxInventory(pkg) {
  const pres = pkg.xml('ppt/presentation.xml')
  const sldSz = childrenOf(pres.documentElement, 'p:sldSz')[0]
  const slideSize = sldSz ? { cx: inch(sldSz.getAttribute('cx')), cy: inch(sldSz.getAttribute('cy')) } : { cx: 10, cy: 7.5 }
  const rels = pkg.relsOf('ppt/presentation.xml')
  const lst = childrenOf(pres.documentElement, 'p:sldIdLst')[0]
  const slides = []
  for (const sldId of lst ? childrenOf(lst, 'p:sldId') : []) {
    const rel = rels.get(sldId.getAttribute('r:id'))
    if (!rel) continue
    const part = pkg.targetOf('ppt/presentation.xml', rel.target)
    if (!pkg.has(part)) continue
    const doc = pkg.xml(part)
    const layoutRel = byRel(pkg, part, 'slideLayout')[0]
    const layoutPart = targetPart(pkg, part, layoutRel)
    let layout
    if (layoutPart && pkg.has(layoutPart)) {
      const cSld = childrenOf(pkg.xml(layoutPart).documentElement, 'p:cSld')[0]
      layout = cSld ? cSld.getAttribute('name') : undefined
    }
    slides.push({
      part,
      id: sldId.getAttribute('id'),
      layout,
      notes: notesText(pkg, part),
      hidden: doc.documentElement.getAttribute('show') === '0',
      shapes: shapesOf(pkg, part, layoutPart),
    })
  }
  return { slideSize, slides }
}

const overlaps = (a, b) => {
  if (!a || !b) return false
  const x = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
  const y = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
  return x > 0.001 && y > 0.001
}

const setNormAutofit = (pkg, part) => {
  const doc = pkg.xml(part)
  for (const bodyPr of elementsOf(doc.documentElement, 'a:bodyPr')) {
    for (const child of [...bodyPr.childNodes]) {
      if (child.type === 'element' && /Autofit$/.test(child.tagName)) bodyPr.removeChild(child)
    }
    bodyPr.appendChild(doc.createElement('a:normAutofit'))
  }
  pkg.putXml(part, doc)
}

export function pptxLayout(pkg, { autofit = false } = {}) {
  const inventory = pptxInventory(pkg)
  const { cx, cy } = inventory.slideSize
  const findings = []
  inventory.slides.forEach((slide, index) => {
    const slideNumber = index + 1
    slide.shapes.forEach((shape, shapeIndex) => {
      if (!shape.box) return
      const { box } = shape
      if (box.w > 0 && box.h > 0 && (box.x < -0.001 || box.y < -0.001 || box.x + box.w > cx + 0.001 || box.y + box.h > cy + 0.001)) {
        findings.push({ rule: 'off-slide', slide: slideNumber, shape: shape.name })
      }
      for (let other = shapeIndex + 1; other < slide.shapes.length; other += 1) {
        const peer = slide.shapes[other]
        if (overlaps(box, peer.box)) findings.push({ rule: 'overlap', slide: slideNumber, shapes: [shape.name, peer.name] })
      }
    })
    if (autofit) setNormAutofit(pkg, slide.part)
  })
  return { findings }
}

const relIdsInXml = (text) => {
  const ids = new Set()
  for (const match of text.matchAll(/\br:(?:id|embed|link|pict|dm|lo|qs|cs)="([^"]+)"/g)) ids.add(match[1])
  for (const match of text.matchAll(/\br:(?:id|embed|link|pict|dm|lo|qs|cs)='([^']+)'/g)) ids.add(match[1])
  return ids
}

const partsWithRels = (pkg) => {
  const parts = new Set()
  for (const name of pkg.parts) {
    if (!name.endsWith('.rels')) continue
    if (name === '_rels/.rels') continue
    const dir = name.slice(0, name.lastIndexOf('/_rels/'))
    const stem = name.slice(name.lastIndexOf('/') + 1).replace(/\.rels$/, '')
    parts.add(dir ? `${dir}/${stem}` : stem)
  }
  return parts
}

const referencedParts = (pkg) => {
  const refs = new Map()
  for (const part of partsWithRels(pkg)) {
    for (const rel of pkg.relsOf(part).values()) {
      if (rel.mode === 'External') continue
      const target = pkg.targetOf(part, rel.target)
      refs.set(target, (refs.get(target) ?? 0) + 1)
    }
  }
  for (const rel of pkg.relsOf('').values()) {
    if (rel.mode === 'External') continue
    const target = pkg.targetOf('', rel.target)
    refs.set(target, (refs.get(target) ?? 0) + 1)
  }
  return refs
}

const relsNameOf = (part) => {
  const slash = part.lastIndexOf('/')
  return slash < 0 ? `_rels/${part}.rels` : `${part.slice(0, slash)}/_rels/${part.slice(slash + 1)}.rels`
}

const isMediaPart = (target) => /^[a-z]+\/media\//i.test(target) || /\.(png|jpe?g|gif|bmp|tiff?|emf|wmf|svg|mp3|mp4|wav|wav)$/i.test(target)

export function pptxClean(pkg, { dryRun = false } = {}) {
  const removed = []
  const candidates = new Set()
  const xmlParts = [...pkg.parts].filter((part) => part.endsWith('.xml') || part.endsWith('.rels'))
  for (const part of xmlParts) {
    if (!part.endsWith('.xml')) continue
    const used = relIdsInXml(pkg.get(part).toString('utf8'))
    const rels = pkg.relsOf(part)
    if (rels.size === 0) continue
    for (const [id, rel] of [...rels]) {
      if (used.has(id)) continue
      if (rel.mode === 'External') { rels.delete(id); continue }
      const target = pkg.targetOf(part, rel.target)
      if (!isMediaPart(target)) continue
      rels.delete(id)
      if (pkg.has(target)) candidates.add(target)
    }
  }
  const refs = referencedParts(pkg)
  for (const target of candidates) {
    if (!pkg.has(target)) continue
    if ((refs.get(target) ?? 0) > 0) continue
    removed.push(target)
    if (dryRun) continue
    pkg.members.delete(target)
    if (pkg.overrides.has(target)) { pkg.overrides.delete(target); pkg.typesDirty = true }
    const relName = target.includes('/') ? `${target.slice(0, target.lastIndexOf('/'))}/_rels/${target.slice(target.lastIndexOf('/') + 1)}.rels` : `_rels/${target}.rels`
    if (pkg.members.has(relName)) pkg.members.delete(relName)
  }
  removed.sort()
  return { removed }
}

const nextSlideNumber = (pkg) => {
  let max = 0
  for (const name of pkg.parts) {
    const match = /^ppt\/slides\/slide(\d+)\.xml$/.exec(name)
    if (match) max = Math.max(max, Number(match[1]))
  }
  return max + 1
}

const nextRelId = (rels) => {
  let max = 0
  for (const id of rels.keys()) {
    const match = /^rId(\d+)$/.exec(id)
    if (match) max = Math.max(max, Number(match[1]))
  }
  let candidate = max + 1
  while (rels.has(`rId${candidate}`)) candidate += 1
  return `rId${candidate}`
}

const duplicateSlide = (pkg, part) => {
  const number = nextSlideNumber(pkg)
  const copyPart = `ppt/slides/slide${number}.xml`
  pkg.put(copyPart, pkg.get(part))
  const contentType = pkg.contentType(part)
  if (contentType) pkg.override(copyPart, contentType)
  const sourceRels = pkg.relsOf(part)
  const copyRels = new Map()
  const rels = pkg.relsOf(copyPart)
  rels.clear()
  for (const rel of sourceRels.values()) {
    if (nsRel(rel) === 'notesSlide') {
      const sourceNotes = pkg.targetOf(part, rel.target)
      if (pkg.has(sourceNotes)) {
        let notesNumber = 1
        while (pkg.parts.has(`ppt/notesSlides/notesSlide${notesNumber}.xml`)) notesNumber += 1
        const notesPart = `ppt/notesSlides/notesSlide${notesNumber}.xml`
        pkg.put(notesPart, pkg.get(sourceNotes))
        const notesType = pkg.contentType(sourceNotes)
        if (notesType) pkg.override(notesPart, notesType)
        const sourceNotesRelsName = relsNameOf(sourceNotes)
        if (pkg.has(sourceNotesRelsName)) pkg.put(relsNameOf(notesPart), pkg.get(sourceNotesRelsName))
        const notesRels = pkg.relsOf(notesPart)
        for (const notesRel of notesRels.values()) {
          if (nsRel(notesRel) === 'slide') notesRel.target = `../slides/slide${number}.xml`
        }
        const newId = nextRelId(rels)
        rels.set(newId, { id: newId, type: rel.type, target: `../notesSlides/notesSlide${notesNumber}.xml`, mode: 'Internal' })
        copyRels.set(newId, true)
        continue
      }
    }
    const newId = nextRelId(rels)
    rels.set(newId, { ...rel, id: newId })
  }
  return copyPart
}

export function pptxSlides(pkg, order) {
  const pres = pkg.xml('ppt/presentation.xml')
  const rels = pkg.relsOf('ppt/presentation.xml')
  const lst = childrenOf(pres.documentElement, 'p:sldIdLst')[0]
  if (!lst) return { order }
  const entries = childrenOf(lst, 'p:sldId').map((element) => ({ element, id: element.getAttribute('id'), rid: element.getAttribute('r:id') }))
  const slides = entries.map((entry) => {
    const rel = rels.get(entry.rid)
    return { ...entry, part: rel ? pkg.targetOf('ppt/presentation.xml', rel.target) : undefined }
  })
  let maxId = Math.max(255, ...entries.map((entry) => Number(entry.id) || 0))
  const used = new Set()
  const next = []
  for (const item of order) {
    const slide = slides[item - 1]
    if (!slide) throw new Error(`unknown slide ${item}`)
    if (!used.has(item)) {
      used.add(item)
      next.push({ id: slide.id, rid: slide.rid })
      continue
    }
    const copyPart = duplicateSlide(pkg, slide.part)
    const rid = nextRelId(rels)
    rels.set(rid, { id: rid, type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide', target: `slides/${copyPart.slice('ppt/slides/'.length)}`, mode: 'Internal' })
    maxId += 1
    next.push({ id: String(maxId), rid })
  }
  for (const entry of entries) lst.removeChild(entry.element)
  for (const item of next) {
    const element = pres.createElement('p:sldId')
    element.setAttribute('id', item.id)
    element.setAttribute('r:id', item.rid)
    lst.appendChild(element)
  }
  pkg.putXml('ppt/presentation.xml', pres)
  return { order }
}

// Work in presentation order, not filename order. Only targeted slide/notes XML is
// rewritten. Master, layout, theme and image parts are never round-tripped.
const officeRel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const drawingNs = 'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"'
const presentation = 'ppt/presentation.xml'
const groupProps = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>'
const noteShape = id => `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="Notes"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p/></p:txBody></p:sp>`
const invalidEdit = () => { throw Object.assign(new Error('Invalid presentation edit'), { code: 'office/invalid-request' }) }

function linkPart(pkg, from, type, to) {
  const rels = pkg.relsOf(from), id = nextRelId(rels)
  rels.set(id, { id, type: officeRel + '/' + type, mode: 'Internal', target: posix.relative(posix.dirname(from), to) })
  return id
}

function newNotesPart(pkg, type, content) {
  let index = 1
  const path = () => `ppt/${type}s/${type}${index}.xml`
  while (pkg.has(path()) || pkg.has(relsNameOf(path()))) index++
  const part = path()
  pkg.put(part, content)
  pkg.override(part, 'application/vnd.openxmlformats-officedocument.presentationml.' + type + '+xml')
  return part
}

function ensureNotesMaster(pkg) {
  const existing = byRel(pkg, presentation, 'notesMaster')[0]
  if (existing) {
    const part = targetPart(pkg, presentation, existing)
    if (existing.mode === 'External' || !pkg.has(part) || pkg.xml(part).documentElement.tagName !== 'p:notesMaster') invalidEdit()
    return part
  }
  const colors = '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>'
  const part = newNotesPart(pkg, 'notesMaster', `<p:notesMaster ${drawingNs}><p:cSld><p:spTree>${groupProps}${noteShape(2)}</p:spTree></p:cSld>${colors}</p:notesMaster>`)
  const master = targetPart(pkg, presentation, byRel(pkg, presentation, 'slideMaster')[0])
  const theme = master && targetPart(pkg, master, byRel(pkg, master, 'theme')[0])
  if (theme && pkg.has(theme)) linkPart(pkg, part, 'theme', theme)
  const doc = pkg.xml(presentation), root = doc.documentElement
  const list = doc.createElement('p:notesMasterIdLst')
  const entry = list.appendChild(doc.createElement('p:notesMasterId'))
  entry.setAttribute('r:id', linkPart(pkg, presentation, 'notesMaster', part))
  if (!root.hasAttribute('xmlns:r')) entry.setAttribute('xmlns:r', officeRel)
  root.insertBefore(list, childrenOf(root).find(node => node.tagName !== 'p:sldMasterIdLst'))
  pkg.putXml(presentation, doc)
  return part
}

function setSlideNote(pkg, slide, note) {
  const rel = byRel(pkg, slide, 'notesSlide')[0]
  let part = targetPart(pkg, slide, rel)
  if (!rel) {
    if (!note) return
    const master = ensureNotesMaster(pkg)
    part = newNotesPart(pkg, 'notesSlide', `<p:notes ${drawingNs}><p:cSld><p:spTree>${groupProps}${noteShape(2)}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:notes>`)
    linkPart(pkg, slide, 'notesSlide', part)
    linkPart(pkg, part, 'slide', slide)
    linkPart(pkg, part, 'notesMaster', master)
  }
  const doc = pkg.xml(part)
  if (rel?.mode === 'External' || doc.documentElement.tagName !== 'p:notes') invalidEdit()
  let body = noteBody(doc)
  if (!body) {
    const tree = elementsOf(doc.documentElement, 'p:spTree')[0]
    if (!tree) invalidEdit()
    const ids = new Set(elementsOf(tree, 'p:cNvPr').map(node => node.getAttribute('id')))
    let id = 2
    while (ids.has(String(id))) id++
    body = doc.importNode(parseXml(noteShape(id)).documentElement, true)
    tree.insertBefore(body, childrenOf(tree, 'p:extLst')[0])
  }
  let text = childrenOf(body, 'p:txBody')[0]
  if (!text) {
    text = body.insertBefore(doc.createElement('p:txBody'), childrenOf(body, 'p:extLst')[0])
    text.appendChild(doc.createElement('a:bodyPr'))
  }
  const paragraphs = childrenOf(text, 'a:p')
  for (const p of paragraphs) text.removeChild(p)
  for (const [index,line] of note.split(/\r\n?|\n/).entries()) {
    const old = paragraphs[index] ?? paragraphs[0]
    const p = text.appendChild(doc.createElement('a:p'))
    const style = old && childrenOf(old, 'a:pPr')[0]
    if (style) p.appendChild(style.cloneNode(true))
    const run = p.appendChild(doc.createElement('a:r'))
    const font = old && elementsOf(old, 'a:rPr')[0]
    if (font) run.appendChild(font.cloneNode(true))
    run.appendChild(doc.createElement('a:t')).textContent = line
  }
  pkg.putXml(part, doc)
}

function* slideGroups(pkg, parts, edit) {
  for (const [i, part] of parts.entries()) {
    if (edit.slideNumber && edit.slideNumber !== i + 1) continue
    const root = pkg.xml(part).documentElement
    if (root.tagName !== 'p:sld') invalidEdit()
    let shapeIndex = 0
    for (const shape of elementsOf(root).filter(node => ['p:sp','p:graphicFrame','p:cxnSp'].includes(node.tagName))) {
      const paragraphs = elementsOf(shape, 'a:p')
      if (!paragraphs.length) continue
      shapeIndex++
      const shapeId = elementsOf(shape, 'p:cNvPr')[0]?.getAttribute('id')
      if (edit.shapeIndex && shapeIndex !== edit.shapeIndex || edit.shapeId && String(edit.shapeId) !== shapeId) continue
      const location = { slideNumber: i + 1, shapeId, shapeIndex }
      for (const paragraph of paragraphs) {
        let nodes = []
        for (const child of [...childrenOf(paragraph), null]) {
          if (child?.tagName === 'a:r') nodes.push(...childrenOf(child, 'a:t'))
          else if (nodes.length) {
            yield { part, nodes, location }
            nodes = []
          }
        }
      }
    }
  }
}

function removeSlide(pkg, list, index, parts) {
  const node = childrenOf(list, 'p:sldId')[index]
  const [part] = parts.splice(index, 1)
  list.removeChild(node)
  pkg.relsOf(presentation).delete(node.getAttribute('r:id'))
  if (parts.includes(part)) return
  const notes = targetPart(pkg, part, byRel(pkg, part, 'notesSlide')[0])
  const removed = new Set([part, notes].filter(Boolean))
  for (const owner of partsWithRels(pkg)) {
    if (removed.has(owner)) continue
    const rels = pkg.relsOf(owner)
    for (const [id, rel] of rels) {
      if (rel.mode === 'External' || !removed.has(targetPart(pkg, owner, rel))) continue
      rels.delete(id)
      const doc = pkg.xml(owner)
      for (const link of elementsOf(doc.documentElement).filter(el => el.getAttribute('r:id') === id)) link.parentNode.removeChild(link)
      pkg.putXml(owner, doc)
    }
  }
  for (const name of removed) {
    pkg.members.delete(name)
    pkg.members.delete(relsNameOf(name))
    pkg.rels.delete(name)
    if (pkg.overrides.delete(name)) pkg.typesDirty = true
  }
}

function textShape(id, name, text, y, boxHeight, size, color, bold) {
  const paragraphs = text.map(line => `<a:p><a:pPr><a:spcAft><a:spcPts val="650"/></a:spcAft></a:pPr><a:r><a:rPr lang="zh-CN" sz="${size}" b="${bold ? '1' : '0'}"><a:solidFill><a:srgbClr val="${color}"/></a:solidFill></a:rPr><a:t>${escapeText(line)}</a:t></a:r></a:p>`).join('');
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="725000" y="${y}"/><a:ext cx="10740000" cy="${boxHeight}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr><p:txBody><a:bodyPr wrap="square"><a:normAutofit/></a:bodyPr><a:lstStyle/>${paragraphs || '<a:p/>'}</p:txBody></p:sp>`;
}

export function slideXml({ title, bullets = [] }) {
  const heading = textShape(2, 'Title', [title], 550000, 1300000, 3000, '18222C', true);
  const body = textShape(3, 'Body', bullets.map(line => `• ${line}`), 2000000, 4250000, 1800, '2F4457', false);
  return `<p:sld ${drawingNs} xmlns:r="${officeRel}"><p:cSld><p:spTree>${groupProps}${heading}${body}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`;
}

export function pptxEdit(pkg, { slideEdits, replacements, replaceAll }) {
  const pres = pkg.xml(presentation)
  const list = childrenOf(pres.documentElement, 'p:sldIdLst')[0]
  if (!list) invalidEdit()
  const parts = childrenOf(list, 'p:sldId').map(node => {
    const rel = pkg.relsOf(presentation).get(node.getAttribute('r:id'))
    const part = targetPart(pkg, presentation, rel)
    if (nsRel(rel) !== 'slide' || rel.mode === 'External' || !pkg.has(part)) invalidEdit()
    return part
  })
  const changed = new Set(), budget = { remaining: 2_000_000 }
  for (const edit of slideEdits ?? [{ replacements }]) {
    const slideNumber = edit.slideNumber ?? edit.slide
    const index = slideNumber - 1
    if (slideEdits && !parts[index] && !(edit.action === 'insert' && index === parts.length && edit.side !== 'after')) invalidEdit()
    if (edit.action === 'delete') {
      changed.delete(parts[index])
      removeSlide(pkg, list, index, parts)
      continue
    }
    let part = parts[index]
    if (edit.action === 'insert') {
      const position = index + Number(edit.side === 'after')
      const adjacent = part ?? parts.at(-1)
      const layout = adjacent && targetPart(pkg, adjacent, byRel(pkg, adjacent, 'slideLayout')[0])
      const slides = childrenOf(list, 'p:sldId')
      const node = pres.createElement('p:sldId')
      part = 'ppt/slides/slide' + nextSlideNumber(pkg) + '.xml'
      pkg.put(part, slideXml(edit))
      pkg.override(part, 'application/vnd.openxmlformats-officedocument.presentationml.slide+xml')
      if (layout) linkPart(pkg, part, 'slideLayout', layout)
      node.setAttribute('id', String(1 + Math.max(255, ...slides.map(item => Number(item.getAttribute('id'))))))
      node.setAttribute('r:id', linkPart(pkg, presentation, 'slide', part))
      list.insertBefore(node, slides[position])
      parts.splice(position, 0, part)
    }
    for (const replacement of edit.replacements ?? []) {
      const selector = { slideNumber, shapeId: edit.shapeId, shapeIndex: edit.shapeIndex, replaceAll, ...replacement }
      for (const target of replaceText(slideGroups(pkg, parts, selector), selector, budget)) changed.add(target)
    }
    if (Object.hasOwn(edit, 'note')) {
      if (/[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u.test(edit.note) || pkg.xml(part).documentElement.tagName !== 'p:sld') invalidEdit()
      setSlideNote(pkg, part, edit.note)
    }
  }
  if (slideEdits?.some(edit => edit.action)) pkg.putXml(presentation, pres)
  for (const part of changed) pkg.putXml(part, pkg.xml(part))
  return pkg.save()
}
