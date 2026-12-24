// OOXML package model: parts, content types and relationships.
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseXml, serialize } from './xml.js'
import { readZip, writeZip } from './zip.js'

const MARKER = '.ds-unpack.json'
const REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const TYPE_NS = 'http://schemas.openxmlformats.org/package/2006/content-types'

const dirOf = (part) => (part.includes('/') ? part.slice(0, part.lastIndexOf('/')) : '')
const baseOf = (part) => part.slice(part.lastIndexOf('/') + 1)

const relsName = (part) => (part === '' ? '_rels/.rels' : `${dirOf(part)}/_rels/${baseOf(part)}.rels`)
const partOfRels = (name) => {
  if (name === '_rels/.rels') return ''
  const dir = dirname(name)
  const stem = name.slice(name.lastIndexOf('/') + 1).replace(/\.rels$/, '')
  return `${dir}/../${stem}`.replace(/^\.\//, '').replace(/\/\.\.\//g, '/')
}

export const unsafeName = (name) => {
  if (!name || name.startsWith('/') || /^[A-Za-z]:[\\/]/.test(name)) return true
  const normalized = name.replace(/\\/g, '/')
  if (normalized.split('/').some((part) => part === '..')) return true
  return false
}

const resolveTarget = (part, target) => {
  if (/^[A-Za-z]+:/.test(target)) return target
  const clean = target.split('#')[0]
  if (clean.startsWith('/')) return clean.slice(1)
  const stack = dirOf(part) ? dirOf(part).split('/') : []
  for (const piece of clean.split('/')) {
    if (!piece || piece === '.') continue
    if (piece === '..') stack.pop()
    else stack.push(piece)
  }
  return stack.join('/')
}

const parseRels = (xmlText) => {
  const doc = parseXml(xmlText)
  const map = new Map()
  const walk = (node) => {
    for (const child of node.childNodes ?? []) {
      if (child.type !== 'element') continue
      if (child.tagName === 'Relationship') {
        const id = child.getAttribute('Id')
        map.set(id, {
          id,
          type: child.getAttribute('Type') ?? '',
          target: child.getAttribute('Target') ?? '',
          mode: child.getAttribute('TargetMode') === 'External' ? 'External' : 'Internal',
        })
      }
      walk(child)
    }
  }
  walk(doc.documentElement)
  return map
}

const relsXml = (rels) => {
  const doc = parseXml(`<Relationships xmlns="${REL_NS}"></Relationships>`)
  for (const rel of rels.values()) {
    const element = doc.createElement('Relationship')
    element.setAttribute('Id', rel.id)
    element.setAttribute('Type', rel.type)
    element.setAttribute('Target', rel.target)
    if (rel.mode === 'External') element.setAttribute('TargetMode', 'External')
    doc.documentElement.appendChild(element)
  }
  return serialize(doc)
}

const parseTypes = (xmlText) => {
  const doc = parseXml(xmlText)
  const defaults = new Map()
  const overrides = new Map()
  const walk = (node) => {
    for (const child of node.childNodes ?? []) {
      if (child.type !== 'element') continue
      if (child.tagName === 'Default') defaults.set(String(child.getAttribute('Extension') ?? '').toLowerCase(), child.getAttribute('ContentType') ?? '')
      if (child.tagName === 'Override') {
        const part = String(child.getAttribute('PartName') ?? '').replace(/^\//, '')
        overrides.set(part, child.getAttribute('ContentType') ?? '')
      }
      walk(child)
    }
  }
  walk(doc.documentElement)
  return { defaults, overrides }
}

const typesXml = ({ defaults, overrides }) => {
  const doc = parseXml(`<Types xmlns="${TYPE_NS}"></Types>`)
  for (const [extension, contentType] of defaults) {
    const element = doc.createElement('Default')
    element.setAttribute('Extension', extension)
    element.setAttribute('ContentType', contentType)
    doc.documentElement.appendChild(element)
  }
  for (const [part, contentType] of overrides) {
    const element = doc.createElement('Override')
    element.setAttribute('PartName', `/${part}`)
    element.setAttribute('ContentType', contentType)
    doc.documentElement.appendChild(element)
  }
  return serialize(doc)
}

const assertSafeTree = (root, relative) => {
  const pieces = relative.split('/')
  let current = root
  for (const piece of pieces) {
    current = join(current, piece)
    if (!existsSync(current)) break
    const info = lstatSync(current)
    if (info.isSymbolicLink()) throw new Error(`refusing to write through a symbolic link: ${current}`)
  }
}

export class Package {
  constructor() {
    this.members = new Map()
    this.types = { defaults: new Map(), overrides: new Map() }
    this.typesLoaded = false
    this.typesDirty = false
    this.rels = new Map()
    this.relsOriginal = new Map()
    this.xmlCache = new Map()
  }

  static open(source, zipOptions = {}) {
    const pkg = new Package()
    const buffer = Buffer.isBuffer(source) ? source : readFileSync(source)
    for (const member of readZip(buffer, zipOptions)) {
      if (unsafeName(member.name)) throw new Error(`unsafe member name: ${member.name}`)
      pkg.members.set(member.name, member)
    }
    if (!pkg.members.has('[Content_Types].xml')) throw new Error('not an Office package: [Content_Types].xml is missing')
    pkg.preloadRels()
    return pkg
  }

  static loadDir(dir) {
    const pkg = new Package()
    const walk = (root, prefix) => {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (prefix === '' && entry.name === MARKER) continue
        const full = join(root, entry.name)
        const name = prefix === '' ? entry.name : `${prefix}/${entry.name}`
        if (entry.isDirectory()) walk(full, name)
        else if (entry.isFile()) pkg.members.set(name, { name, data: readFileSync(full) })
      }
    }
    walk(dir, '')
    if (!pkg.members.has('[Content_Types].xml')) throw new Error('not an Office package: [Content_Types].xml is missing')
    pkg.preloadRels()
    return pkg
  }

  preloadRels() {
    for (const name of this.members.keys()) {
      if (!name.endsWith('.rels')) continue
      this.relsOf(partFromRelsName(name))
    }
    return this
  }

  get parts() { return new Set(this.members.keys()) }

  get(name) {
    const member = this.members.get(name)
    if (!member) throw new Error(`part not found: ${name}`)
    if (member.data === undefined) throw new Error(`part not loaded: ${name}`)
    return member.data
  }

  has(name) { return this.members.has(name) }

  put(name, data) {
    const buffer = Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(String(data), 'utf8')
    this.members.set(name, { name, data: buffer, dirty: true })
    this.xmlCache.delete(name)
    if (name.endsWith('.rels')) this.refreshRels(name)
  }

  refreshRels(name) {
    const part = partFromRelsName(name)
    let map = new Map()
    try {
      map = parseRels(this.members.get(name).data.toString('utf8'))
    } catch {
      map = new Map()
    }
    this.rels.set(part, map)
    this.relsOriginal.set(part, copyRels(map))
  }

  xml(name) {
    if (this.xmlCache.has(name)) return this.xmlCache.get(name)
    const doc = parseXml(this.get(name).toString('utf8'))
    this.xmlCache.set(name, doc)
    return doc
  }

  putXml(name, doc) {
    this.put(name, serialize(doc))
    this.xmlCache.set(name, doc)
  }

  loadTypes() {
    if (this.typesLoaded) return this.types
    const member = this.members.get('[Content_Types].xml')
    this.types = parseTypes(member.data.toString('utf8'))
    this.typesLoaded = true
    return this.types
  }

  get overrides() { return this.loadTypes().overrides }

  override(part, contentType) {
    const overrides = this.overrides
    overrides.set(part, contentType)
    this.typesDirty = true
  }

  contentType(part) {
    const { defaults, overrides } = this.loadTypes()
    if (overrides.has(part)) return overrides.get(part)
    const extension = part.includes('.') ? part.slice(part.lastIndexOf('.') + 1).toLowerCase() : ''
    return defaults.get(extension)
  }

  relsOf(part) {
    if (this.rels.has(part)) return this.rels.get(part)
    const name = relsName(part)
    const member = this.members.get(name)
    let map = new Map()
    if (member) {
      try {
        map = parseRels(member.data.toString('utf8'))
      } catch {
        map = new Map()
      }
    }
    this.rels.set(part, map)
    this.relsOriginal.set(part, copyRels(map))
    return map
  }

  targetOf(part, target) { return resolveTarget(part, target) }

  materialize() {
    if (this.typesLoaded || this.typesDirty) {
      if (this.typesDirty) {
        this.members.set('[Content_Types].xml', { name: '[Content_Types].xml', data: Buffer.from(typesXml(this.types)), dirty: true })
      }
    }
    for (const [part, map] of this.rels) {
      const name = relsName(part)
      const original = this.relsOriginal.get(part) ?? new Map()
      const changed = map.size !== original.size || [...map].some(([id, rel]) => {
        const old = original.get(id)
        return !old || old.target !== rel.target || old.type !== rel.type || old.mode !== rel.mode
      })
      if (!changed) continue
      if (map.size === 0) this.members.delete(name)
      else this.members.set(name, { name, data: Buffer.from(relsXml(map)), dirty: true })
    }
    return this
  }

  save() {
    this.materialize()
    const all = [...this.members.values()]
    const types = all.find((member) => member.name === '[Content_Types].xml')
    const ordered = types ? [types, ...all.filter((member) => member !== types)] : all
    return writeZip(ordered.map((member) => (member.raw && !member.dirty ? { name: member.name, raw: member.raw, crc: member.crc, size: member.size } : { name: member.name, data: member.data ?? Buffer.alloc(0) })))
  }

  unpack(dir) {
    this.materialize()
    if (existsSync(dir)) {
      assertNoSymlinks(dir)
      if (!existsSync(join(dir, MARKER)) || !statSync(dir).isDirectory()) throw new Error(`${dir} is not an unpacked package`)
      for (const entry of readdirSync(dir)) rmSync(join(dir, entry), { recursive: true, force: true })
    } else {
      mkdirSync(dir, { recursive: true })
    }
    writeFileSync(join(dir, MARKER), '{"format":"ds-company-unpack","v":1}\n')
    for (const [name, member] of this.members) {
      const target = join(dir, name)
      assertSafeTree(dir, name)
      mkdirSync(dirname(target), { recursive: true })
      let data = member.data
      if (data === undefined) throw new Error(`part not loaded: ${name}`)
      const pretty = (name.endsWith('.xml') || name.endsWith('.rels')) && !(name.endsWith('.rels') && !member.dirty)
      if (pretty) {
        try {
          data = Buffer.from(serialize(parseXml(data.toString('utf8')), { pretty: true }), 'utf8')
        } catch {
          data = Buffer.from(data)
        }
      }
      writeFileSync(target, data)
    }
  }
}

const assertNoSymlinks = (root) => {
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === MARKER) continue
      const full = join(dir, entry.name)
      if (entry.isSymbolicLink()) throw new Error(`refusing to unpack into a directory that holds a symbolic link: ${full}`)
      if (entry.isDirectory()) walk(full)
    }
  }
  walk(root)
}

const copyRels = (map) => new Map([...map].map(([id, rel]) => [id, { ...rel }]))

const partFromRelsName = (name) => {
  if (name === '_rels/.rels') return ''
  const index = name.lastIndexOf('/_rels/')
  const dir = index > 0 ? name.slice(0, index) : ''
  const stem = name.slice(name.lastIndexOf('/') + 1).replace(/\.rels$/, '')
  return dir ? `${dir}/${stem}` : stem
}

export { MARKER as UNPACK_MARKER, parseRels, parseTypes, relsName, resolveTarget }
